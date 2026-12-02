// cbt/js/test.js - Acadex CBT Engine (with academic session/term integration)
//
// THEME / FULLSCREEN UPDATE:
//  - initializeTest() now splits setup from actual test start. The engine
//    waits for a CustomEvent 'acadex:start-test' (fired from test.html's
//    fullscreen prompt) before starting the timer and loading question 1.
//  - Subject-tab highlighting now uses an `.active` CSS class instead of
//    inline styles, so the dark theme defined in test.html can style it.
//
// TITLE FIX:
//  - In CBT mode, the title now reads "Assigned CBT: {subject}" and shows
//    the real subject name — resolved from (in order) testData.subjectName,
//    a question's subjectName/subject, or fetched from Firestore via the
//    stored subjectId. Falls back to the subjectId itself, then to
//    "Assigned Test" as a last resort.
//  - initializeTest() is now async to await the subject fetch. All other
//    behaviour (anti-cheat, submission, results, solutions) is preserved
//    exactly as before.
//
// SOLUTION MODAL EXIT FIX:
//  - After submission, when the student is on the Detailed Solutions modal,
//    the top "X" close button, the backdrop click, the browser/hardware
//    back button (popstate), and Escape now all redirect straight to the
//    dashboard — never back to the test/question page.

import { auth, db } from '../../js/firebase-config.js';
import {
    collection, addDoc, getDocs, doc, updateDoc,
    increment, serverTimestamp, setDoc, getDoc
} from "https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.11.0/firebase-auth.js";
import { initAcademicCalendar, getCurrentTerm, getCurrentSession } from '../../js/academic-calendar.js';
import * as service from '../../js/service.js';
import { toast } from '../../js/error-handler.js';

// =============================================
// WEAKNESS DETECTION & RECOMMENDATION ENGINE
// =============================================

function getTopicFromQuestion(question) {
    if (question.topic && typeof question.topic === 'string' && question.topic.trim() !== '') {
        return question.topic.trim();
    }
    const possibleFields = ['topicName', 'category', 'subjectTopic'];
    for (const field of possibleFields) {
        if (question[field] && typeof question[field] === 'string' && question[field].trim() !== '') {
            return question[field].trim();
        }
    }
    console.warn('No topic field found in question. Available keys:', Object.keys(question));
    return 'General';
}

function generateWeaknessReport(userAnswers, questions) {
  const topicMap = new Map();
  questions.forEach((q, index) => {
    const answer = userAnswers[index];
    if (answer === null) return;
    const subject = q.subject || 'General';
    const topic = getTopicFromQuestion(q);
    const key = subject + '|' + topic;
    const isCorrect = (answer === q.correctAnswer);
    if (!topicMap.has(key)) {
      topicMap.set(key, { subject: subject, topic: topic, total: 0, correct: 0 });
    }
    const record = topicMap.get(key);
    record.total += 1;
    if (isCorrect) record.correct += 1;
  });
  const topics = Array.from(topicMap.values()).map(record => {
    const accuracy = Math.round((record.correct / record.total) * 100);
    let level = 'Weak';
    if (accuracy >= 70) level = 'Strong';
    else if (accuracy >= 50) level = 'Average';
    return Object.assign({}, record, { accuracy: accuracy, level: level });
  });
  const subjectGroups = {};
  topics.forEach(t => {
    if (!subjectGroups[t.subject]) subjectGroups[t.subject] = [];
    subjectGroups[t.subject].push(t);
  });
  return Object.entries(subjectGroups).map(function (entry) {
    return { subject: entry[0], topics: entry[1] };
  });
}

async function saveTopicStats(userId, topicStats) {
  if (!userId || !topicStats || topicStats.length === 0) return;
  try {
    for (const subjectData of topicStats) {
      for (const topic of subjectData.topics) {
        await service.saveTopicStats(userId, {
          subject: subjectData.subject,
          topic: topic.topic,
          total: topic.total,
          correct: topic.correct,
          accuracy: topic.accuracy,
          level: topic.level,
          timestamp: new Date()
        });
      }
    }
    console.log("Topic stats saved successfully");
  } catch (error) {
    console.error("Error saving topic stats:", error);
  }
}

async function updateCumulativeTopicStats(userId, topicStats) {
    if (!userId || !topicStats || topicStats.length === 0) return;
    try {
        for (const subjectData of topicStats) {
            for (const topic of subjectData.topics) {
                const sanitizedSubject = subjectData.subject.replace(/[^a-zA-Z0-9]/g, '_');
                const sanitizedTopic = topic.topic.replace(/[^a-zA-Z0-9]/g, '_');
                const docId = sanitizedSubject + '_' + sanitizedTopic;
                const docRef = doc(db, "users", userId, "topicCumulative", docId);
                const docSnap = await getDoc(docRef);
                let previousAccuracy = null;
                if (docSnap.exists()) {
                    const data = docSnap.data();
                    const prevTotal = data.totalAnswered || 0;
                    const prevCorrect = data.totalCorrect || 0;
                    previousAccuracy = prevTotal > 0 ? Math.round((prevCorrect / prevTotal) * 100) : 0;
                }
                const updateData = {
                    subject: subjectData.subject,
                    topic: topic.topic,
                    totalAnswered: increment(topic.total),
                    totalCorrect: increment(topic.correct),
                    lastUpdated: serverTimestamp(),
                    lastPracticed: serverTimestamp()
                };
                if (previousAccuracy !== null) {
                    updateData.lastAccuracy = previousAccuracy;
                }
                await setDoc(docRef, updateData, { merge: true });
            }
        }
        console.log("Cumulative topic stats updated with trend info");
    } catch (error) {
        console.error("Error updating cumulative topic stats:", error);
    }
}

async function fetchCumulativeTopicStats(userId) {
    if (!userId) return [];
    try {
        const stats = await service.getTopicCumulative(userId);
        return stats;
    } catch (error) {
        console.error("Error fetching cumulative topic stats:", error);
        return [];
    }
}

function calculateCumulativeWeakness(cumulativeStats) {
    const topics = cumulativeStats.map(stat => {
        const totalAnswered = stat.totalAnswered || 0;
        const totalCorrect = stat.totalCorrect || 0;
        const accuracy = totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : 0;
        let level = 'Weak';
        if (accuracy >= 70) level = 'Strong';
        else if (accuracy >= 50) level = 'Average';
        return {
            subject: stat.subject,
            topic: stat.topic,
            totalAnswered: totalAnswered,
            totalCorrect: totalCorrect,
            accuracy: accuracy,
            level: level,
            lastAccuracy: stat.lastAccuracy,
            lastPracticed: stat.lastPracticed ? stat.lastPracticed.toDate() : null
        };
    });
    const reliableTopics = topics.filter(t => t.totalAnswered >= 5);
    const sortedAsc = reliableTopics.slice().sort((a, b) => a.accuracy - b.accuracy);
    const sortedDesc = reliableTopics.slice().sort((a, b) => b.accuracy - a.accuracy);
    const weakTopics = sortedAsc.filter(t => t.level === 'Weak').slice(0, 10);
    const strongTopics = sortedDesc.filter(t => t.level === 'Strong').slice(0, 2);
    return { weakTopics: weakTopics, strongTopics: strongTopics };
}

function generateSmartRecommendations(weakTopics) {
    if (!weakTopics || weakTopics.length === 0) {
        return ["Great job! Keep practicing to maintain your strengths."];
    }
    const groupedBySubject = new Map();
    weakTopics.forEach(topic => {
        if (!groupedBySubject.has(topic.subject)) {
            groupedBySubject.set(topic.subject, { subject: topic.subject, topics: [] });
        }
        groupedBySubject.get(topic.subject).topics.push(topic);
    });
    const templates = {
        critical: [
            "{topic} needs urgent attention. Start with simpler practice questions.",
            "{topic} is a critical weakness. Master the basics before attempting harder questions.",
            "Your performance in {topic} is very low. Focus on fundamental concepts."
        ],
        weak: [
            "Spend more time strengthening {topic}.",
            "{topic} requires consistent practice. Try 2-3 Quick Tests this week.",
            "Dedicate extra study sessions to {topic}."
        ],
        improving: [
            "You are improving in {topic}. Keep practicing to cross 50%.",
            "Good progress in {topic}! A few more drills and you'll master it.",
            "{topic} is getting better. Stay consistent!"
        ],
        declining: [
            "Your performance in {topic} is dropping. Revise fundamentals before another drill.",
            "{topic} needs a refresher. Review notes and retry questions.",
            "Don't let {topic} slip! Go back to the basics."
        ],
        timeBased: [
            "You haven't practiced {topic} recently. Attempt a Quick Test to refresh.",
            "It's been a while since you practiced {topic}. A short review will help.",
            "{topic} needs a quick refresher - try a few questions now."
        ],
        grouped: [
            "{subject} needs attention. Focus on {topics} this week.",
            "Your weak areas in {subject} are {topics}. Prioritize them.",
            "Strengthen {subject} by practicing {topics}."
        ]
    };
    function randomTemplate(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
    const candidates = [];
    groupedBySubject.forEach((group, subject) => {
        const topics = group.topics;
        if (topics.length >= 2) {
            const topicNames = topics.map(t => t.topic).join(', ');
            let template = randomTemplate(templates.grouped);
            candidates.push(template.replace('{subject}', subject).replace('{topics}', topicNames));
        } else {
            const topic = topics[0];
            const accuracy = topic.accuracy;
            const lastAccuracy = topic.lastAccuracy;
            const lastPracticed = topic.lastPracticed;
            let severity = accuracy < 35 ? 'critical' : 'weak';
            let trend = 'stable';
            if (lastAccuracy !== undefined && lastAccuracy !== null) {
                if (accuracy > lastAccuracy) trend = 'improving';
                else if (accuracy < lastAccuracy) trend = 'declining';
            }
            let pool;
            if (trend === 'improving') pool = templates.improving;
            else if (trend === 'declining') pool = templates.declining;
            else pool = templates[severity];
            let message = randomTemplate(pool).replace('{topic}', topic.topic);
            if (lastPracticed) {
                const daysAgo = (Date.now() - lastPracticed.getTime()) / (1000 * 60 * 60 * 24);
                if (daysAgo > 5) {
                    const timeHint = randomTemplate(templates.timeBased).replace('{topic}', topic.topic);
                    message += ' ' + timeHint;
                }
            }
            candidates.push(message);
        }
    });
    const shuffled = candidates.sort(() => Math.random() - 0.5);
    const selected = shuffled.slice(0, 3);
    if (selected.length === 0) return ["Great job! Keep practicing to maintain your strengths."];
    return selected;
}

// =============================================
// DOM Elements
// =============================================
const testSubject = document.getElementById('testSubject');
const questionCounter = document.getElementById('questionCounter');
const currentQuestionSpan = document.getElementById('currentQuestion');
const totalQuestionsSpan = document.getElementById('totalQuestions');
const timerElement = document.getElementById('timer');
const questionContent = document.getElementById('questionContent');
const optionsContainer = document.getElementById('optionsContainer');
const progressBar = document.getElementById('progressBar');
const questionDots = document.getElementById('questionDots');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const getResultBtn = document.getElementById('getResultBtn');
const submitModal = document.getElementById('submitModal');
const resultsModal = document.getElementById('resultsModal');
const cancelSubmit = document.getElementById('cancelSubmit');
const confirmSubmit = document.getElementById('confirmSubmit');
const answeredCount = document.getElementById('answeredCount');
const totalQuestionsModal = document.getElementById('totalQuestionsModal');
const finalScore = document.getElementById('finalScore');
const scoreLabel = document.getElementById('scoreLabel');
const correctCount = document.getElementById('correctCount');
const totalQuestionsCount = document.getElementById('totalQuestionsCount');
const performanceMessage = document.getElementById('performanceMessage');
const backToDashboard = document.getElementById('backToDashboard');
const subjectTabs = document.getElementById('subjectTabs');
const subjectBreakdown = document.getElementById('subjectBreakdown');
const subjectBreakdownList = document.getElementById('subjectBreakdownList');

let testData = null;
let timeRemaining = 0;
let timerInterval = null;
let currentQuestionIndex = 0;
let currentUser = null;
let subjectStartIndices = {};
let subjectCounts = {};

// Fullscreen-gated start:
let testDataReady = false;
let testStarted   = false;
let startTriggered = false;

// ============================================================
// ANTI-CHEAT MODULE
// ============================================================

const DASHBOARD_URL = '../../student/student-portal.html';

let tabSwitchCount = 0;
let isSubmitting = false;
let lastViolationTs = 0;

const VIOLATION_DEDUPE_MS = 5000;
const FIRST_WARNING_MS    = 15000;
const SECOND_MODAL_MS     = 5000;

let warningIntervalHandle = null;
let warningEndTime = 0;

const antiCheatWarningModal  = document.getElementById('antiCheatWarningModal');
const fullscreenWarningModal = document.getElementById('fullscreenWarningModal');

function showAntiCheatModal(message, autoCloseMs) {
    if (!antiCheatWarningModal) return;
    if (warningIntervalHandle) {
        clearInterval(warningIntervalHandle);
        warningIntervalHandle = null;
    }
    const msgEl = antiCheatWarningModal.querySelector('.antiCheatMessage');
    const cdEl  = antiCheatWarningModal.querySelector('.antiCheatCountdown');
    if (msgEl) msgEl.textContent = message;
    antiCheatWarningModal.classList.add('is-visible');
    antiCheatWarningModal.setAttribute('aria-hidden', 'false');
    if (autoCloseMs === null || autoCloseMs === undefined) {
        if (cdEl) cdEl.textContent = 'Please wait...';
        return;
    }
    warningEndTime = Date.now() + autoCloseMs;
    const tick = function () {
        const remaining = warningEndTime - Date.now();
        const seconds = Math.max(0, Math.ceil(remaining / 1000));
        if (cdEl) {
            cdEl.textContent = seconds > 0
                ? 'Closing in ' + seconds + ' second' + (seconds === 1 ? '' : 's') + '...'
                : 'Closing...';
        }
        if (remaining <= 0) {
            antiCheatWarningModal.classList.remove('is-visible');
            antiCheatWarningModal.setAttribute('aria-hidden', 'true');
            if (warningIntervalHandle) {
                clearInterval(warningIntervalHandle);
                warningIntervalHandle = null;
            }
        }
    };
    tick();
    warningIntervalHandle = setInterval(tick, 250);
}

function hideAntiCheatModal() {
    if (!antiCheatWarningModal) return;
    if (warningIntervalHandle) {
        clearInterval(warningIntervalHandle);
        warningIntervalHandle = null;
    }
    antiCheatWarningModal.classList.remove('is-visible');
    antiCheatWarningModal.setAttribute('aria-hidden', 'true');
}

let wasFullscreenActive = false;

function getFullscreenElement() {
    return (
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement ||
        null
    );
}

function showFullscreenWarning() {
    if (!fullscreenWarningModal) return;
    fullscreenWarningModal.classList.add('is-visible');
    fullscreenWarningModal.setAttribute('aria-hidden', 'false');
}

function hideFullscreenWarning() {
    if (!fullscreenWarningModal) return;
    fullscreenWarningModal.classList.remove('is-visible');
    fullscreenWarningModal.setAttribute('aria-hidden', 'true');
}

function handleFullscreenChange() {
    const isFullscreen = !!getFullscreenElement();
    if (isFullscreen) {
        wasFullscreenActive = true;
        hideFullscreenWarning();
    } else if (wasFullscreenActive) {
        showFullscreenWarning();
    }
}

function logViolation(type, detail) {
    try {
        if (!currentUser || !currentUser.uid) return;
        const schoolId = localStorage.getItem('userSchoolId');
        if (!schoolId) return;
        addDoc(collection(db, 'cbtViolations'), {
            userId: currentUser.uid,
            schoolId: schoolId,
            testId: (testData && testData.testId) ? testData.testId : null,
            cbtId:  (testData && testData.cbtId)  ? testData.cbtId  : null,
            type: type,
            detail: String(detail || '').slice(0, 200),
            remainingSeconds: typeof timeRemaining === 'number' ? timeRemaining : null,
            questionIndex: typeof currentQuestionIndex === 'number' ? currentQuestionIndex : null,
            timestamp: serverTimestamp()
        }).catch(function () {});
    } catch (err) {}
}

function registerViolation(reason) {
    if (isSubmitting) return;
    const now = Date.now();
    if (now - lastViolationTs < VIOLATION_DEDUPE_MS) return;
    lastViolationTs = now;
    tabSwitchCount++;

    if (tabSwitchCount === 1) {
        logViolation('first_violation', reason);
        showAntiCheatModal(
            'You left the exam window. This is your ONLY warning. ' +
            'The timer is still running. Doing it again will immediately auto-submit your test.',
            FIRST_WARNING_MS
        );
        return;
    }

    logViolation('second_violation', reason);
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }

    showAntiCheatModal(
        'Repeated violation detected. Your test is being submitted automatically...',
        null
    );

    submitTest(true, SECOND_MODAL_MS, 'auto').catch(function (err) {
        console.warn('Auto-submit failed, forcing redirect:', err);
        try { window.removeEventListener('beforeunload', preventBeforeUnload); } catch (err2) {}
        window.location.href = DASHBOARD_URL;
    });
}

function handleVisibilityLoss() {
    if (!document.hidden) return;
    registerViolation('visibilitychange');
}

function handleWindowBlur() {
    registerViolation('window_blur');
}

function preventRefresh(e) {
    const key = e.key;
    const isRefreshKey =
        key === 'F5' ||
        (e.ctrlKey  && (key === 'r' || key === 'R')) ||
        (e.ctrlKey  && e.shiftKey && (key === 'r' || key === 'R')) ||
        (e.metaKey  && (key === 'r' || key === 'R'));
    if (isRefreshKey) {
        e.preventDefault();
        e.stopPropagation();
        showAntiCheatModal('Page refresh is not allowed during the test. Please continue.', 2500);
        return false;
    }
}

function preventBeforeUnload(e) {
    e.preventDefault();
    e.returnValue = 'Your test is in progress. Leaving this page will discard your answers.';
    return e.returnValue;
}

function preventClipboard(e) {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') return;
    e.preventDefault();
    e.stopPropagation();
    showAntiCheatModal('Copy / paste is disabled during the test.', 2000);
    logViolation('clipboard_blocked', e.type);
    return false;
}

function preventContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    showAntiCheatModal('Right-click is disabled during the test.', 2000);
    logViolation('right_click_blocked');
    return false;
}

function handleKeyBlock(e) {
    const k = (e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['c','v','x','a'].indexOf(k) !== -1) {
        e.preventDefault(); e.stopPropagation();
        showAntiCheatModal('This shortcut is disabled during the test.', 2000);
        logViolation('shortcut_blocked', 'ctrl+' + k);
        return false;
    }
    if ((e.ctrlKey || e.metaKey) && ['s','p','u'].indexOf(k) !== -1) {
        e.preventDefault(); e.stopPropagation();
        showAntiCheatModal('This action is disabled during the test.', 2000);
        logViolation('shortcut_blocked', 'ctrl+' + k);
        return false;
    }
    if (k === 'f12' || ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i','j','c'].indexOf(k) !== -1)) {
        e.preventDefault(); e.stopPropagation();
        showAntiCheatModal('Developer tools are disabled during the test.', 2000);
        logViolation('devtools_blocked', k);
        return false;
    }
    if (k === 'printscreen') {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText('').catch(function () {});
            }
        } catch (err) {}
        e.preventDefault();
        showAntiCheatModal('Screenshots are not allowed during the test.', 2500);
        logViolation('screenshot_attempt');
        return false;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 's') {
        e.preventDefault(); e.stopPropagation();
        showAntiCheatModal('Screenshots are not allowed during the test.', 2500);
        logViolation('screenshot_attempt');
        return false;
    }
}

function preventSelectStart(e) {
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') return;
    e.preventDefault();
}
function preventDragStart(e) { e.preventDefault(); }

function initAntiCheat() {
    document.addEventListener('visibilitychange', handleVisibilityLoss);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('keydown', preventRefresh, true);
    window.addEventListener('beforeunload', preventBeforeUnload);
    document.addEventListener('keydown', handleKeyBlock, true);
    document.addEventListener('copy',  preventClipboard, true);
    document.addEventListener('cut',   preventClipboard, true);
    document.addEventListener('paste', preventClipboard, true);
    document.addEventListener('contextmenu', preventContextMenu, true);
    document.addEventListener('selectstart', preventSelectStart, true);
    document.addEventListener('dragstart',   preventDragStart,   true);

    ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']
        .forEach(function (evt) {
            document.addEventListener(evt, handleFullscreenChange);
        });
}

async function forceSubmitAndRedirect() {
    if (isSubmitting) {
        try { window.removeEventListener('beforeunload', preventBeforeUnload); } catch (err) {}
        window.location.href = DASHBOARD_URL;
        return;
    }
    try { window.removeEventListener('beforeunload', preventBeforeUnload); } catch (err) {}
    await submitTest(true);
}

// =============================================
// HELPER: Shuffle
// =============================================
function shuffleArray(array) {
    const shuffled = array.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = shuffled[i];
        shuffled[i] = shuffled[j];
        shuffled[j] = tmp;
    }
    return shuffled;
}

// =============================================
// HELPER: HTML escape (safe subject name rendering)
// =============================================
function escapeHtmlBasic(str) {
    if (str == null) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// =============================================
// HELPER: Resolve the CBT subject name
// =============================================
// Priority:
//   1. testData.subjectName                (set by teacher-cbt.js saveTestToFirestore)
//   2. testData.questions[0].subjectName
//   3. testData.questions[0].subject        (if not 'general')
//   4. testData.subject                     (if not 'general')
//   5. Fetch from Firestore via subjectId
//   6. Raw subjectId
//   7. "Assigned Test"
async function resolveCbtSubjectName() {
    if (!testData) return 'Assigned Test';

    // 1. Direct testData.subjectName
    if (testData.subjectName && typeof testData.subjectName === 'string' && testData.subjectName.trim()) {
        return testData.subjectName.trim();
    }

    const q0 = (Array.isArray(testData.questions) && testData.questions[0]) ? testData.questions[0] : null;

    // 2. From first question's subjectName
    if (q0 && q0.subjectName && typeof q0.subjectName === 'string' && q0.subjectName.trim()) {
        return q0.subjectName.trim();
    }

    // 3. From first question's subject field (skip generic 'general')
    if (q0 && q0.subject && typeof q0.subject === 'string' &&
        q0.subject.trim() && q0.subject.toLowerCase() !== 'general') {
        return q0.subject.trim();
    }

    // 4. From testData.subject (skip generic 'general')
    if (testData.subject && typeof testData.subject === 'string' &&
        testData.subject.trim() && testData.subject.toLowerCase() !== 'general') {
        return testData.subject.trim();
    }

    // 5. Fetch from Firestore using subjectId
    const subjectId = testData.subjectId || (q0 && q0.subjectId) || null;
    if (subjectId) {
        const name = await fetchSubjectNameById(subjectId);
        if (name) return name;
        // Last resort: show the raw ID rather than nothing
        return subjectId;
    }

    // 6. Ultimate fallback
    return 'Assigned Test';
}

// Try several paths to resolve a subject name from its ID.
async function fetchSubjectNameById(subjectId) {
    if (!subjectId) return null;
    const schoolId = localStorage.getItem('userSchoolId');

    // A) Direct 'subjects/{id}' doc read
    try {
        const snap = await getDoc(doc(db, 'subjects', subjectId));
        if (snap.exists()) {
            const data = snap.data() || {};
            const name = data.name || data.subjectName || data.title;
            if (name) return name;
        }
    } catch (e) {
        console.warn('[test.js] Direct subject lookup failed:', e);
    }

    // B) School-scoped 'schools/{schoolId}/subjects/{id}'
    if (schoolId) {
        try {
            const snap = await getDoc(doc(db, 'schools', schoolId, 'subjects', subjectId));
            if (snap.exists()) {
                const data = snap.data() || {};
                const name = data.name || data.subjectName || data.title;
                if (name) return name;
            }
        } catch (e) {
            console.warn('[test.js] School-subject lookup failed:', e);
        }
    }

    // C) Fetch all subjects for school and find by id
    if (schoolId && service && typeof service.getSubjectsBySchool === 'function') {
        try {
            const subjects = await service.getSubjectsBySchool(schoolId);
            const found = (subjects || []).find(function (s) { return s && s.id === subjectId; });
            if (found && found.name) return found.name;
        } catch (e) {
            console.warn('[test.js] Subject lookup via service failed:', e);
        }
    }

    return null;
}

// =============================================
// START-TEST EVENT (from fullscreen prompt)
// =============================================
function maybeStartTest() {
    if (testStarted) return;
    if (!testDataReady) return;
    if (!startTriggered) return;
    doStartTest();
}

function doStartTest() {
    if (testStarted) return;
    testStarted = true;
    startTimer();
    loadQuestion(0);
    updateProgressBar();
    updateAnsweredCount();
}

document.addEventListener('acadex:start-test', function () {
    startTriggered = true;
    maybeStartTest();
});

// =============================================
// INITIALIZATION
// =============================================
document.addEventListener('DOMContentLoaded', function () {
    document.getElementById('currentYear').textContent = new Date().getFullYear();

    const schoolId = localStorage.getItem('userSchoolId');
    const studentId = localStorage.getItem('studentId');
    if (!schoolId || !studentId) {
        toast.error('Invalid session. Please log in again.');
        window.location.href = '../../index.html';
        return;
    }

    onAuthStateChanged(auth, async function (user) {
        if (!user) {
            window.location.href = '../../index.html';
        } else {
            currentUser = user;
            await initAcademicCalendar().catch(function (e) {
                console.warn('Academic calendar init failed:', e);
            });
            await loadTestData();
        }
    });

    prevBtn.addEventListener('click', showPreviousQuestion);
    nextBtn.addEventListener('click', showNextQuestion);
    getResultBtn.addEventListener('click', showSubmitModal);
    cancelSubmit.addEventListener('click', hideSubmitModal);
    confirmSubmit.addEventListener('click', function () { submitTest(false); });
    backToDashboard.addEventListener('click', goToDashboard);
    document.addEventListener('keydown', handleKeyboardNavigation);

    initAntiCheat();
});

// =============================================
// HELPER FUNCTIONS
// =============================================
function fixExcelFraction(value) {
    if (typeof value !== "string") return value;
    const months = { Jan: "1", Feb: "2", Mar: "3", Apr: "4", May: "5", Jun: "6", Jul: "7", Aug: "8", Sep: "9", Oct: "10", Nov: "11", Dec: "12" };
    const match1 = value.match(/^(\d{1,2})-([A-Za-z]{3})$/);
    if (match1) {
        const day = parseInt(match1[1], 10);
        const monthAbbr = match1[2];
        if (months[monthAbbr]) return day + '/' + months[monthAbbr];
    }
    const match2 = value.match(/^([A-Za-z]{3})-(\d{1,2})$/);
    if (match2) {
        const monthAbbr = match2[1];
        const day = parseInt(match2[2], 10);
        if (months[monthAbbr]) return months[monthAbbr] + '/' + day;
    }
    return value;
}

function formatTextForDisplay(text) {
    if (!text) return "";
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/\n/g, '<br>');
}

function processSolutionText(text) {
    if (!text) return '';
    let processed = text.replace(/\^(\d+)/g, '<sup>$1</sup>').replace(/_(\d+)/g, '<sub>$1</sub>');
    processed = processed.replace(/([A-Z][a-z]?)(\d+)/g, function (match, element, number) {
        return element + '<sub>' + number + '</sub>';
    });
    return processed.replace(/\n/g, '<br>');
}

// =============================================
// LOAD TEST DATA
// =============================================
async function loadTestData() {
    const savedTest = sessionStorage.getItem('currentTest');
    if (!savedTest) {
        toast.error('No test found. Please start a test from the dashboard.');
        window.location.href = DASHBOARD_URL;
        return;
    }
    try {
        testData = JSON.parse(savedTest);
        console.log("Test data loaded:", testData);
        await initializeTest();
    } catch (error) {
        console.error('Error loading test data:', error);
        toast.error('Error loading test. Please try again.');
        window.location.href = DASHBOARD_URL;
    }
}

async function initializeTest() {
    if (!testData || !testData.questions) {
        toast.error('Error: Test questions not loaded properly.');
        window.location.href = DASHBOARD_URL;
        return;
    }

    if (testData.mode === 'cbt') {
        const subjectName = await resolveCbtSubjectName();
        testSubject.innerHTML = '<i class="fas fa-laptop"></i> Assigned CBT: ' + escapeHtmlBasic(subjectName);
    } else if (testData.mode === 'jamb_drill') {
        const subjectsList = testData.subjects.map(function (s) { return s.name; }).join(' + ');
        testSubject.innerHTML = '<i class="fas fa-graduation-cap"></i> JAMB Drill: ' + subjectsList;
        let idx = 0;
        testData.subjects.forEach(function (subj) {
            subjectStartIndices[subj.value] = idx;
            subjectCounts[subj.value] = subj.count;
            idx += subj.count;
        });
        renderSubjectTabs();
    } else if (testData.mode === 'waec_neco') {
        const subjectName = testData.subject ? testData.subject.charAt(0).toUpperCase() + testData.subject.slice(1) : 'Unknown Subject';
        testSubject.innerHTML = '<i class="fas fa-school"></i> WAEC/NECO Drill: ' + subjectName;
    } else {
        const subjectName = testData.subject ? testData.subject.charAt(0).toUpperCase() + testData.subject.slice(1) : 'Unknown Subject';
        testSubject.innerHTML = '<i class="fas fa-book"></i> Quick Test: ' + subjectName + ' - ' + (testData.examType || 'Test');
    }

    totalQuestionsSpan.textContent = testData.totalQuestions || testData.questions.length;
    totalQuestionsModal.textContent = testData.totalQuestions || testData.questions.length;
    timeRemaining = testData.totalTime || (testData.questions.length * 120);
    updateTimerDisplay();

    if (!testData.userAnswers) {
        testData.userAnswers = new Array(testData.questions.length).fill(null);
    }
    generateQuestionDots();

    // Mark setup complete and try to start (waits for fullscreen event too)
    testDataReady = true;
    if (startTriggered || window.__acadexTestStartTriggered) {
        startTriggered = true;
        maybeStartTest();
    }
}

function renderSubjectTabs() {
    if (!subjectTabs || testData.mode !== 'jamb_drill') return;
    subjectTabs.style.display = 'block';
    subjectTabs.innerHTML = '';
    testData.subjects.forEach(function (subj) {
        const tab = document.createElement('button');
        tab.className = 'subject-tab';
        tab.dataset.subject = subj.value;
        tab.textContent = subj.name;
        tab.addEventListener('click', function () { switchToSubject(subj.value); });
        subjectTabs.appendChild(tab);
    });
    highlightActiveSubjectTab(testData.questions[0] && testData.questions[0].subject);
}

function highlightActiveSubjectTab(subject) {
    document.querySelectorAll('.subject-tab').forEach(function (tab) {
        tab.classList.toggle('active', tab.dataset.subject === subject);
    });
}

function switchToSubject(subject) {
    if (subjectStartIndices[subject] !== undefined) {
        loadQuestion(subjectStartIndices[subject]);
        highlightActiveSubjectTab(subject);
    }
}

function loadQuestion(index) {
    if (!testData || !testData.questions || index < 0 || index >= testData.questions.length) return;
    currentQuestionIndex = index;
    const question = testData.questions[index];
    if (!question) return;

    questionContent.innerHTML = '';
    const hasQuestionText = question.questionText && question.questionText.trim() !== '';
    const hasQuestionImage = question.questionImage;
    let questionHTML = '';
    if (hasQuestionText && hasQuestionImage) {
        questionHTML = '<div class="question-text-content">' + formatTextForDisplay(question.questionText) + '</div><div class="question-image-container"><img src="' + question.questionImage + '" alt="Question image" class="question-image"></div>';
    } else if (hasQuestionText) {
        questionHTML = '<div class="question-text-content">' + formatTextForDisplay(question.questionText) + '</div>';
    } else if (hasQuestionImage) {
        questionHTML = '<div class="question-image-container"><img src="' + question.questionImage + '" alt="Question image" class="question-image"></div>';
    } else {
        questionHTML = '<div class="question-text-content">Question content not available</div>';
    }
    questionContent.innerHTML = questionHTML;
    currentQuestionSpan.textContent = index + 1;
    optionsContainer.innerHTML = '';

    const rawOptions = question.options || {
        A: question.optionA || "",
        B: question.optionB || "",
        C: question.optionC || "",
        D: question.optionD || ""
    };
    const options = {
        A: fixExcelFraction(rawOptions.A),
        B: fixExcelFraction(rawOptions.B),
        C: fixExcelFraction(rawOptions.C),
        D: fixExcelFraction(rawOptions.D)
    };
    ['A', 'B', 'C', 'D'].forEach(function (letter) {
        if (options[letter]) {
            const optionElement = document.createElement('div');
            optionElement.className = 'option';
            optionElement.dataset.option = letter;
            if (testData.userAnswers[index] === letter) optionElement.classList.add('selected');
            optionElement.innerHTML = '<div class="option-letter">' + letter + '</div><div class="option-text">' + options[letter] + '</div>';
            optionElement.addEventListener('click', function () { selectOption(letter); });
            optionsContainer.appendChild(optionElement);
        }
    });

    prevBtn.disabled = index === 0;
    nextBtn.disabled = index === testData.questions.length - 1;
    updateActiveDot(index);
    updateProgressBar();
    if (testData.mode === 'jamb_drill' && question.subject) highlightActiveSubjectTab(question.subject);
}

function selectOption(optionLetter) {
    document.querySelectorAll('.option').forEach(function (opt) { opt.classList.remove('selected'); });
    const selected = document.querySelector('.option[data-option="' + optionLetter + '"]');
    if (selected) selected.classList.add('selected');
    testData.userAnswers[currentQuestionIndex] = optionLetter;
    updateAnsweredDot(currentQuestionIndex);
    updateAnsweredCount();
}

function generateQuestionDots() {
    if (!testData || !testData.questions) return;
    questionDots.innerHTML = '';
    for (let i = 0; i < testData.questions.length; i++) {
        const dot = document.createElement('div');
        dot.className = 'dot';
        if (i === currentQuestionIndex) dot.classList.add('active');
        if (testData.userAnswers && testData.userAnswers[i] !== null) dot.classList.add('answered');
        dot.dataset.index = i;
        dot.addEventListener('click', (function (idx) {
            return function () { loadQuestion(idx); };
        })(i));
        questionDots.appendChild(dot);
    }
}

function updateActiveDot(index) {
    document.querySelectorAll('.dot').forEach(function (dot, i) {
        dot.classList.remove('active');
        if (i === index) dot.classList.add('active');
    });
}

function updateAnsweredDot(index) {
    const dot = document.querySelector('.dot[data-index="' + index + '"]');
    if (dot) dot.classList.add('answered');
}

function updateProgressBar() {
    if (!testData || !testData.questions) return;
    const progress = ((currentQuestionIndex + 1) / testData.questions.length) * 100;
    progressBar.style.width = progress + '%';
}

function updateAnsweredCount() {
    if (!testData || !testData.userAnswers) return;
    const answered = testData.userAnswers.filter(function (a) { return a !== null; }).length;
    answeredCount.textContent = answered;
}

function showPreviousQuestion() { if (currentQuestionIndex > 0) loadQuestion(currentQuestionIndex - 1); }
function showNextQuestion() { if (currentQuestionIndex < testData.questions.length - 1) loadQuestion(currentQuestionIndex + 1); }

function startTimer() {
    updateTimerDisplay();
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(function () {
        timeRemaining--;
        updateTimerDisplay();
        if (timeRemaining <= 300) timerElement.classList.add('warning');
        if (timeRemaining <= 0) {
            clearInterval(timerInterval);
            timerInterval = null;
            autoSubmitTest();
        }
    }, 1000);
}

function updateTimerDisplay() {
    const minutes = Math.floor(timeRemaining / 60);
    const seconds = timeRemaining % 60;
    timerElement.textContent = String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
}

function showSubmitModal() { updateAnsweredCount(); submitModal.style.display = 'flex'; }
function hideSubmitModal() { submitModal.style.display = 'none'; }

function autoSubmitTest() {
    getResultBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Time\'s Up! Submitting...';
    setTimeout(function () { submitTest(false, 0, 'auto'); }, 1000);
}

// =============================================
// SAVE TEST RESULT TO FIRESTORE
// =============================================
async function saveTestResultToFirestore(score, correctAnswers, rawScore, subjectScores, submissionType = 'manual') {
    try {
        if (!currentUser) {
            await new Promise(function (resolve) { setTimeout(resolve, 200); });
            if (!auth.currentUser) throw new Error("User not authenticated");
            currentUser = auth.currentUser;
        }
        const schoolId = localStorage.getItem('userSchoolId');
        if (!schoolId) throw new Error("School ID missing");

        let classId = null;
        let className = null;
        try {
            const studentData = await service.getStudentById(currentUser.uid);
            if (studentData) {
                classId = studentData.classId || null;
                className = studentData.className || null;
                if (classId && !className) {
                    const classData = await service.getClassById(classId);
                    if (classData) className = classData.name || null;
                }
            } else {
                console.warn("Student document not found for UID:", currentUser.uid);
            }
        } catch (err) {
            console.warn("Could not fetch student class info:", err);
        }

        const subjectName = testData.mode === 'quick'
            ? (testData.subject ? testData.subject.charAt(0).toUpperCase() + testData.subject.slice(1) : 'Unknown Subject')
            : testData.mode === 'jamb_drill' ? 'JAMB Drill' : testData.mode === 'waec_neco' ? 'WAEC/NECO Drill' : (testData.title || 'CBT Test');

        let userName = currentUser.displayName || '';
        if (!userName && currentUser.email) userName = currentUser.email.split('@')[0];
        if (!userName) userName = 'Anonymous';

        const questionsData = testData.questions.map(function (q, index) {
            return {
                id: q.id || ('q-' + index),
                questionText: q.questionText || "",
                hasQuestionImage: !!q.questionImage,
                correctAnswer: q.correctAnswer || "",
                userAnswer: testData.userAnswers[index] || null,
                subject: q.subject || testData.subject
            };
        });

        let session = '';
        let term = '';
        try {
            session = getCurrentSession();
            term = getCurrentTerm();
        } catch (e) {
            console.warn('Academic calendar not ready, using empty strings for session/term');
        }

        const resultData = {
            completedAt: new Date(),
            correctAnswers: correctAnswers,
            rawScore: rawScore,
            examType: testData.examType || "Practice",
            mode: testData.mode || 'quick',
            plan: 'full_access',
            questions: questionsData,
            score: score,
            subject: testData.subject || "general",
            subjectName: subjectName,
            testId: testData.testId || ('test-' + Date.now()),
            timeSpent: (testData.totalTime || (testData.questions.length * 120)) - timeRemaining,
            totalQuestions: testData.questions.length,
            userAnswers: testData.userAnswers.map(function (a) { return a || null; }),
            userId: currentUser.uid,
            userName: userName,
            schoolId: schoolId,
            cbtId: testData.cbtId || null,
            classId: classId,
            className: className,
            session: session,
            term: term
        };

        if (testData.mode === 'jamb_drill') {
            resultData.subjects = testData.subjects;
            resultData.subjectScores = subjectScores;
            resultData.totalRawScore = rawScore;
            resultData.totalPossible = testData.totalQuestions;
        } else if (testData.mode === 'waec_neco' && subjectScores) {
            resultData.subjectScores = subjectScores;
            resultData.totalRawScore = rawScore;
            resultData.totalPossible = testData.totalQuestions;
        }

        console.log("Saving test result to Firestore via service:", resultData);
        const docRef = await service.saveTestResult(resultData);
        console.log('Test result saved to Firestore with ID:', docRef);

        // Per-student submission marker for CBT tests (non-fatal).
        if (testData.mode === 'cbt' && testData.cbtId) {
            try {
                const submissionDocId = testData.cbtId + '_' + currentUser.uid;
                await setDoc(doc(db, 'cbt_submissions', submissionDocId), {
                    cbtId: testData.cbtId,
                    studentId: currentUser.uid,
                    schoolId: schoolId,
                    testResultId: docRef,
                    score: score,
                    rawScore: correctAnswers,
                    totalQuestions: testData.questions.length,
                    submittedAt: serverTimestamp(),
                    submissionType: submissionType
                }, { merge: true });
            } catch (e) {
                console.warn('Failed to write cbt_submissions record (non-fatal):', e);
            }
        }

        toast.success('Test result saved successfully!');
        return docRef;
    } catch (error) {
        console.error('ERROR SAVING TO FIRESTORE:', error);
        toast.error('Failed to save test result: ' + (error.message || 'Please try again.'));
        throw error;
    }
}

// =============================================
// SUBMIT TEST
// =============================================
async function submitTest(redirectAfter, minRedirectDelayMs, explicitSubmissionType) {
    if (isSubmitting) return;
    isSubmitting = true;
    const submissionStartTs = Date.now();

    redirectAfter = !!redirectAfter;
    minRedirectDelayMs = minRedirectDelayMs || 0;
    const submissionType = explicitSubmissionType || (redirectAfter ? 'auto' : 'manual');

    window.removeEventListener('beforeunload', preventBeforeUnload);

    hideSubmitModal();
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
    getResultBtn.classList.add('btn-loading');
    getResultBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Calculating Score...';

    try {
        let correctAnswers = 0;
        testData.questions.forEach(function (question, idx) {
            if (testData.userAnswers[idx] === question.correctAnswer) correctAnswers++;
        });

        let finalDisplayScore;
        let rawScore = correctAnswers;
        let subjectScores = null;
        if (testData.mode === 'jamb_drill') {
            subjectScores = {};
            testData.subjects.forEach(function (subj) { subjectScores[subj.value] = { correct: 0, total: subj.count }; });
            testData.questions.forEach(function (q, idx) {
                if (testData.userAnswers[idx] === q.correctAnswer) {
                    const subj = q.subject;
                    if (subj && subjectScores[subj]) subjectScores[subj].correct++;
                }
            });
            finalDisplayScore = Math.round((correctAnswers / testData.totalQuestions) * 400);
            scoreLabel.textContent = '/400 Score';
        } else if (testData.mode === 'waec_neco') {
            subjectScores = {};
            subjectScores[testData.subject] = { correct: correctAnswers, total: testData.totalQuestions };
            finalDisplayScore = Math.round((correctAnswers / testData.questions.length) * 100);
            scoreLabel.textContent = '% Score';
        } else {
            finalDisplayScore = Math.round((correctAnswers / testData.questions.length) * 100);
            scoreLabel.textContent = '% Score';
        }

        const isCbtExam = (testData.examType === 'CBT' || testData.mode === 'cbt');
        if (!isCbtExam) {
            const topicStats = generateWeaknessReport(testData.userAnswers, testData.questions);
            if (topicStats.length > 0) {
                saveTopicStats(currentUser.uid, topicStats).catch(function (e) { console.warn(e); });
                await updateCumulativeTopicStats(currentUser.uid, topicStats);
                const cumulative = await fetchCumulativeTopicStats(currentUser.uid);
                let filtered = cumulative;
                if (testData.mode === 'quick' || testData.mode === 'waec_neco') filtered = cumulative.filter(function (s) { return s.subject === testData.subject; });
                else if (testData.mode === 'jamb_drill') filtered = cumulative.filter(function (s) { return testData.subjects.map(function (x) { return x.value; }).indexOf(s.subject) !== -1; });
                const cw = calculateCumulativeWeakness(filtered);
                testData.weakTopics = cw.weakTopics;
                testData.strongTopics = cw.strongTopics;
                testData.recommendations = generateSmartRecommendations(cw.weakTopics);
            } else {
                testData.weakTopics = [];
                testData.strongTopics = [];
                testData.recommendations = [];
            }
        } else {
            testData.weakTopics = [];
            testData.strongTopics = [];
            testData.recommendations = [];
        }

        let saveSuccess = false;
        try {
            await saveTestResultToFirestore(finalDisplayScore, correctAnswers, correctAnswers, subjectScores, submissionType);
            saveSuccess = true;
        } catch (firstError) {
            if (firstError.message.indexOf('permission') !== -1 || firstError.code === 'permission-denied') {
                console.warn("Permission denied, attempting to refresh user session...");
                await new Promise(function (resolve) { setTimeout(resolve, 500); });
                currentUser = auth.currentUser;
                if (currentUser) {
                    await saveTestResultToFirestore(finalDisplayScore, correctAnswers, correctAnswers, subjectScores, submissionType);
                    saveSuccess = true;
                } else {
                    throw new Error("Authentication lost. Please log in again.");
                }
            } else {
                throw firstError;
            }
        }

        if (!saveSuccess) throw new Error("Failed to save test result after retry.");

        if (redirectAfter) {
            if (minRedirectDelayMs > 0) {
                const elapsed = Date.now() - submissionStartTs;
                const wait = minRedirectDelayMs - elapsed;
                if (wait > 0) await new Promise(function (r) { setTimeout(r, wait); });
            }
            window.location.href = DASHBOARD_URL;
            return;
        }

        let message = "";
        if (testData.mode === 'jamb_drill') {
            const percent = (correctAnswers / testData.questions.length) * 100;
            if (percent >= 90) message = "Excellent! You're on track for a great JAMB score!";
            else if (percent >= 80) message = "Very good! Keep practicing.";
            else if (percent >= 70) message = "Good effort. Review your weak areas.";
            else message = "Keep practicing. You'll improve!";
        } else {
            if (finalDisplayScore >= 90) message = "Excellent! You're a master of this subject!";
            else if (finalDisplayScore >= 80) message = "Great job! You have a strong understanding.";
            else if (finalDisplayScore >= 70) message = "Good work! Keep practicing to improve.";
            else if (finalDisplayScore >= 60) message = "Not bad! Review the topics you missed.";
            else message = "Keep practicing! You'll improve with more study.";
        }
        showResults(finalDisplayScore, correctAnswers, message, subjectScores);
    } catch (error) {
        console.error('Error in submitTest:', error);
        getResultBtn.classList.remove('btn-loading');
        getResultBtn.innerHTML = '<i class="fas fa-check-circle"></i> Submit Test';
        toast.error('Error submitting test: ' + (error.message || 'Please try again.'));
        isSubmitting = false;
        window.addEventListener('beforeunload', preventBeforeUnload);
    }
}

// =============================================
// SHOW RESULTS
// =============================================
function showResults(score, correctAnswers, message, subjectScores) {
    getResultBtn.classList.remove('btn-loading');
    getResultBtn.innerHTML = '<i class="fas fa-check-circle"></i> Submit Test';
    finalScore.textContent = score;
    correctCount.textContent = correctAnswers;
    totalQuestionsCount.textContent = testData.questions.length;
    if (performanceMessage) performanceMessage.textContent = message;

    const isCbtExam = (testData.examType === 'CBT' || testData.mode === 'cbt');

    const topicBreakdownContainer = document.getElementById('topicBreakdownContainer');
    const topicBreakdownList = document.getElementById('topicBreakdownList');
    if (topicBreakdownContainer && topicBreakdownList && !isCbtExam && ((testData.weakTopics && testData.weakTopics.length) || (testData.strongTopics && testData.strongTopics.length))) {
        let html = '';
        if (testData.weakTopics && testData.weakTopics.length) {
            html += '<div style="margin-top: 8px; font-weight: 600; color: #dc3545;">Weak Areas</div>';
            testData.weakTopics.forEach(function (t) {
                html += '<div class="topic-item"><span class="topic-name">' + t.topic + ' (' + t.subject + ')</span><span class="topic-stats">' + t.totalCorrect + '/' + t.totalAnswered + ' (' + t.accuracy + '%)</span><span class="topic-accuracy accuracy-weak">Weak</span></div>';
            });
        }
        if (testData.strongTopics && testData.strongTopics.length) {
            html += '<div style="margin-top: 16px; font-weight: 600; color: #28a745;">Strong Areas</div>';
            testData.strongTopics.forEach(function (t) {
                html += '<div class="topic-item"><span class="topic-name">' + t.topic + ' (' + t.subject + ')</span><span class="topic-stats">' + t.totalCorrect + '/' + t.totalAnswered + ' (' + t.accuracy + '%)</span><span class="topic-accuracy accuracy-strong">Strong</span></div>';
            });
        }
        topicBreakdownList.innerHTML = html;
        topicBreakdownContainer.style.display = 'block';
    } else if (topicBreakdownContainer) {
        topicBreakdownContainer.style.display = 'none';
    }

    const recommendationsContainer = document.getElementById('recommendationsContainer');
    const recommendationsList = document.getElementById('recommendationsList');
    if (recommendationsContainer && recommendationsList && !isCbtExam && testData.recommendations && testData.recommendations.length) {
        recommendationsList.innerHTML = testData.recommendations.map(function (r) { return '<li>' + r + '</li>'; }).join('');
        recommendationsContainer.style.display = 'block';
    } else if (recommendationsContainer) {
        recommendationsContainer.style.display = 'none';
    }

    if (subjectScores && (testData.mode === 'jamb_drill' || testData.mode === 'waec_neco')) {
        subjectBreakdown.style.display = 'block';
        let html = '';
        if (testData.mode === 'jamb_drill') {
            testData.subjects.forEach(function (subj) {
                const data = subjectScores[subj.value] || { correct: 0, total: subj.count };
                html += '<div style="margin: 5px 0;"><strong>' + subj.name + ':</strong> ' + data.correct + '/' + data.total + '</div>';
            });
        } else {
            const subjName = testData.subject.charAt(0).toUpperCase() + testData.subject.slice(1);
            const data = subjectScores[testData.subject] || { correct: correctAnswers, total: testData.totalQuestions };
            html += '<div style="margin: 5px 0;"><strong>' + subjName + ':</strong> ' + data.correct + '/' + data.total + '</div>';
        }
        subjectBreakdownList.innerHTML = html;
    } else {
        subjectBreakdown.style.display = 'none';
    }

    resultsModal.style.display = 'flex';
    addSolutionButton();
    sessionStorage.removeItem('currentTest');
    try {
        sessionStorage.setItem('previousTest', JSON.stringify(Object.assign({}, testData, {
            finalScore: score,
            correctAnswers: correctAnswers,
            completedAt: new Date().toISOString()
        })));
    } catch (e) {}
    isSubmitting = false;
}

function addSolutionButton() {
    const premiumNotification = document.getElementById('premiumNotification');
    if (premiumNotification) premiumNotification.style.display = 'none';

    const modalButtons = document.querySelector('#resultsModal .modal-buttons');
    if (!modalButtons) return;

    const existingBtn = document.getElementById('solutionBtn');
    if (existingBtn) existingBtn.remove();

    const solutionBtn = document.createElement('button');
    solutionBtn.id = 'solutionBtn';
    solutionBtn.className = 'modal-btn';
    solutionBtn.innerHTML = '<i class="fas fa-lightbulb"></i> View Detailed Solutions';
    solutionBtn.style.backgroundColor = '#17a2b8';
    solutionBtn.style.cursor = 'pointer';
    solutionBtn.addEventListener('click', function () {
        resultsModal.style.display = 'none';
        showSolutionsModal(testData.questions, testData.userAnswers);
    });

    const backBtn = document.getElementById('backToDashboard');
    if (backBtn) modalButtons.insertBefore(solutionBtn, backBtn);
    else modalButtons.appendChild(solutionBtn);
}

// =============================================
// SOLUTION MODAL EXIT — ALWAYS GO TO DASHBOARD
// =============================================
// When the student is on the Detailed Solutions modal, browser/hardware
// back navigation must send them straight to the dashboard, never back
// to the test/question page. We push a history entry when the modal
// opens, then trap popstate while the modal is visible.
function handleSolutionModalPopState() {
    const modalEl = document.getElementById('solutionModal');
    if (modalEl && modalEl.style.display === 'flex') {
        goToDashboard();
    }
}
window.addEventListener('popstate', handleSolutionModalPopState);

function showSolutionsModal(questions, userAnswers) {
    const modal = document.getElementById('solutionModal');
    const modalBody = document.getElementById('solutionModalBody');
    if (!modal || !modalBody) return;
    modalBody.innerHTML = '';
    const container = document.createElement('div');
    container.className = 'solutions-container';

    if (testData.mode === 'jamb_drill') {
        testData.subjects.forEach(function (subj) {
            const header = document.createElement('h3');
            header.style.color = 'var(--ios-blue)';
            header.style.margin = '20px 0 10px';
            header.innerHTML = '<i class="fas fa-book"></i> ' + subj.name;
            container.appendChild(header);
            const subjQuestions = questions.filter(function (q) { return q.subject === subj.value; });
            subjQuestions.forEach(function (q) {
                const globalIdx = questions.findIndex(function (qq) { return qq.id === q.id; });
                const solutionItem = createSolutionItem(q, userAnswers[globalIdx], globalIdx + 1);
                container.appendChild(solutionItem);
            });
        });
    } else {
        questions.forEach(function (q, idx) {
            const solutionItem = createSolutionItem(q, userAnswers[idx], idx + 1);
            container.appendChild(solutionItem);
        });
    }

    modalBody.appendChild(container);
    const backDiv = document.createElement('div');
    backDiv.style.marginTop = '30px';
    backDiv.style.paddingTop = '20px';
    backDiv.style.borderTop = '2px solid var(--border-subtle)';
    backDiv.style.textAlign = 'center';
    const backBtn = document.createElement('button');
    backBtn.className = 'modal-btn confirm';
    backBtn.id = 'backToDashboardFromSolution';
    backBtn.innerHTML = '<i class="fas fa-tachometer-alt"></i> Back to Dashboard';
    backBtn.style.backgroundColor = '#28a745';
    backBtn.addEventListener('click', goToDashboard);
    backDiv.appendChild(backBtn);
    modalBody.appendChild(backDiv);
    modal.style.display = 'flex';

    // Arm the browser/hardware back button: pressing back while this modal
    // is open must land on the dashboard, not the test page.
    try {
        history.pushState({ acadexSolutionModal: true }, '', location.href);
    } catch (e) {
        console.warn('history.pushState failed:', e);
    }

    // Top "X" close button → dashboard (never reveal the test page).
    const closeBtn = document.getElementById('closeSolutionModal');
    if (closeBtn) closeBtn.onclick = goToDashboard;

    // Clicking the backdrop also sends the student to the dashboard.
    modal.onclick = function (e) { if (e.target === modal) goToDashboard(); };
}

function createSolutionItem(question, userAnswer, displayNumber) {
    const solutionItem = document.createElement('div');
    solutionItem.className = 'solution-item';
    const correctAnswer = question.correctAnswer;
    const isCorrect = userAnswer === correctAnswer;
    const hasSolutionText = question.solution && question.solution.trim() !== '';
    const hasSolutionImage = question.solutionImage;
    let solutionContent = '';
    if (hasSolutionText && hasSolutionImage) {
        solutionContent = '<div class="solution-text-preserved">' + processSolutionText(question.solution) + '</div><div class="solution-image-container"><img src="' + question.solutionImage + '" alt="Solution image" class="solution-image"></div>';
    } else if (hasSolutionText) {
        solutionContent = '<div class="solution-text-preserved">' + processSolutionText(question.solution) + '</div>';
    } else if (hasSolutionImage) {
        solutionContent = '<div class="solution-image-container"><img src="' + question.solutionImage + '" alt="Solution image" class="solution-image"></div>';
    } else {
        solutionContent = '<div class="solution-text-preserved">No detailed solution available for this question.</div>';
    }

    let questionHtml = '';
    const hasQuestionText = question.questionText && question.questionText.trim() !== '';
    const hasQuestionImage = question.questionImage;
    if (hasQuestionText && hasQuestionImage) {
        questionHtml = '<p><strong>Question:</strong> ' + formatTextForDisplay(question.questionText) + '</p><div class="question-image-container" style="margin:10px 0;"><img src="' + question.questionImage + '" alt="Question image" style="max-width:200px; max-height:150px;"></div>';
    } else if (hasQuestionText) {
        questionHtml = '<p><strong>Question:</strong> ' + formatTextForDisplay(question.questionText) + '</p>';
    } else if (hasQuestionImage) {
        questionHtml = '<div class="question-image-container" style="margin:10px 0;"><img src="' + question.questionImage + '" alt="Question image" style="max-width:200px; max-height:150px;"></div>';
    }

    solutionItem.innerHTML =
        '<h4><i class="fas fa-question-circle"></i> Question ' + displayNumber + '</h4>' +
        questionHtml +
        '<div class="solution-options">' +
            '<p><strong>Your Answer:</strong> <span class="user-answer">' + (userAnswer || 'Not answered') + '</span> ' +
            '<span class="' + (isCorrect ? 'option-correct' : 'option-incorrect') + '">' + (isCorrect ? 'Correct' : 'Incorrect') + '</span></p>' +
            '<p><strong>Correct Answer:</strong> <span class="correct-answer">' + (correctAnswer || 'Not specified') + '</span></p>' +
        '</div>' +
        '<div class="option-explanation"><p><strong>Explanation:</strong></p>' + solutionContent + '</div>';

    const separator = document.createElement('hr');
    separator.style.margin = '20px 0';
    separator.style.border = 'none';
    separator.style.borderTop = '1px solid var(--border-subtle)';
    solutionItem.appendChild(separator);
    return solutionItem;
}

// =============================================
// GO TO DASHBOARD
// =============================================
function goToDashboard() {
    window.removeEventListener('beforeunload', preventBeforeUnload);
    window.location.href = DASHBOARD_URL;
}

function handleKeyboardNavigation(e) {
    // While the Detailed Solutions modal is open, trap keyboard focus on
    // it: Escape → dashboard, and block test-page shortcuts behind it.
    const solutionModalEl = document.getElementById('solutionModal');
    if (solutionModalEl && solutionModalEl.style.display === 'flex') {
        if (e.key === 'Escape') {
            e.preventDefault();
            goToDashboard();
        }
        return;
    }

    if (submitModal.style.display === 'flex' || resultsModal.style.display === 'flex') {
        if (e.key === 'Escape') { hideSubmitModal(); resultsModal.style.display = 'none'; }
        return;
    }
    switch (e.key) {
        case '1': case 'A': case 'a': selectOption('A'); break;
        case '2': case 'B': case 'b': selectOption('B'); break;
        case '3': case 'C': case 'c': selectOption('C'); break;
        case '4': case 'D': case 'd': selectOption('D'); break;
        case 'ArrowLeft': if (currentQuestionIndex > 0) loadQuestion(currentQuestionIndex - 1); break;
        case 'ArrowRight': if (currentQuestionIndex < testData.questions.length - 1) loadQuestion(currentQuestionIndex + 1); break;
        case 'Enter':
            if (currentQuestionIndex < testData.questions.length - 1) loadQuestion(currentQuestionIndex + 1);
            else showSubmitModal();
            break;
        case 'Escape': showSubmitModal(); break;
    }
}