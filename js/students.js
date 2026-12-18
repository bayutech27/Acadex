// students.js - Manage students with name parts, level filtering, dynamic class/subject loading
// FULLY INTEGRATED with Central Academic Calendar (via admin.js exports)
//
// UPDATED: "All students" filter removed — students are now ONLY viewed class by class
//          (or by Inactive/Graduated status) to minimize Firestore reads. The class filter
//          now queries Firestore with `where('classId','==',...)` so only that class's
//          documents are read. The status filters query with `where('status','==',...)`.
//          The hidden "All" button is auto-hidden and the first class is auto-selected.
//
// NEW: Per-student "CBT Access" toggle column. A clean switch toggles the Boolean
//      `cbtAccess` field on the student document. ON = true, OFF = false.
//      If `cbtAccess` does not exist on a legacy record it is treated as ON (allowed)
//      and created as soon as the toggle is used. New students are created with
//      `cbtAccess: false` so the admin must explicitly grant access.
//
// All other existing functionality (status filters, promote, bulk promote, delete,
// subscription banner, credentials modal, email-required-for-secondary, recovery,
// cache invalidation) is preserved unchanged.

import { auth, firebaseConfig } from './firebase-config.js';
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-auth.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-app.js';
import {
  collection, getDocs, query, where, doc, setDoc, serverTimestamp, updateDoc
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';
import { getCurrentSchoolId, protectAdminPage, getCurrentTerm } from './admin.js';
import { handleNewStudentAddition } from './plan.js';
import { showNotification, handleError, showLoader, hideLoader, toast } from './error-handler.js';
import * as service from './service.js';

let currentSchoolId = null;
let subjectsMap = new Map();
let classesMap = new Map();
let editingStudentId = null;
let currentFilter = null; // class name, 'inactive', 'graduated' (no more 'all')
let schoolName = '';
let unsubscribeSub = null;

// Original `required` state of the email input, captured on init from the HTML.
let originalEmailRequired = false;

// DOM elements
let studentForm, modal, admissionNoInput;
let surnameInput, firstNameInput, otherNameInput;
let emailInput, levelSelect, classSelect, subjectsSelect, statusSelect;
let genderSelect, dobInput, ageDisplay, clubInput, passportInput, passportPreviewContainer, passportErrorSpan;
let nationalitySelect, stateSelect, religionSelect, parentPhoneInput;

// ───────────────────────────────────────────────────────────────────────────────
// DIAGNOSTIC + CACHE HELPERS
// ───────────────────────────────────────────────────────────────────────────────
function logStep(step, data = {}) {
  console.log(`[STUDENT-SAVE] ${step}`, {
    schoolId: currentSchoolId,
    ...data
  });
}

function invalidateStudentCaches() {
  try { service.invalidateStudents?.(); } catch (_) {}
  try { service.invalidateStudent?.();  } catch (_) {}
  try { service.invalidateScores?.();   } catch (_) {}
}

function updateEmailRequiredForLevel(level) {
  if (!emailInput) return;
  const lvl = String(level || '').toLowerCase();
  if (lvl === 'nursery' || lvl === 'primary') {
    emailInput.required = false;
    emailInput.removeAttribute('required');
  } else if (lvl === 'secondary') {
    emailInput.required = true;
    emailInput.setAttribute('required', 'required');
  } else {
    emailInput.required = originalEmailRequired;
    if (originalEmailRequired) emailInput.setAttribute('required', 'required');
    else emailInput.removeAttribute('required');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// CBT ACCESS TOGGLE STYLES (injected once)
// ───────────────────────────────────────────────────────────────────────────────
function injectCbtToggleStyles() {
  if (document.getElementById('cbt-toggle-styles')) return;
  const style = document.createElement('style');
  style.id = 'cbt-toggle-styles';
  style.textContent = `
    .cbt-access-toggle {
      position: relative;
      display: inline-block;
      width: 48px;
      height: 26px;
      vertical-align: middle;
    }
    .cbt-access-toggle input {
      opacity: 0;
      width: 0;
      height: 0;
    }
    .cbt-access-toggle .cbt-toggle-slider {
      position: absolute;
      cursor: pointer;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background-color: #cbd5e1;
      transition: background-color .3s ease;
      border-radius: 26px;
      box-shadow: inset 0 1px 3px rgba(0,0,0,0.1);
    }
    .cbt-access-toggle .cbt-toggle-slider:before {
      position: absolute;
      content: "";
      height: 20px;
      width: 20px;
      left: 3px;
      bottom: 3px;
      background-color: #ffffff;
      transition: transform .3s ease;
      border-radius: 50%;
      box-shadow: 0 1px 3px rgba(0,0,0,0.25);
    }
    .cbt-access-toggle input:checked + .cbt-toggle-slider {
      background-color: #10b981;
    }
    .cbt-access-toggle input:checked + .cbt-toggle-slider:before {
      transform: translateX(22px);
    }
    .cbt-access-toggle input:disabled + .cbt-toggle-slider {
      opacity: 0.55;
      cursor: not-allowed;
    }
  `;
  document.head.appendChild(style);
}

// ───────────────────────────────────────────────────────────────────────────────
// LISTS FOR DROPDOWNS
// ───────────────────────────────────────────────────────────────────────────────
const NIGERIAN_STATES = [
  "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno",
  "Cross River", "Delta", "Ebonyi", "Edo", "Ekiti", "Enugu", "Gombe", "Imo", "Jigawa",
  "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi", "Kwara", "Lagos", "Nasarawa", "Niger",
  "Ogun", "Ondo", "Osun", "Oyo", "Plateau", "Rivers", "Sokoto", "Taraba", "Yobe", "Zamfara",
  "FCT Abuja"
];

const COUNTRIES = [
  "Afghanistan", "Albania", "Algeria", "Andorra", "Angola", "Antigua and Barbuda", "Argentina", "Armenia",
  "Australia", "Austria", "Azerbaijan", "Bahamas", "Bahrain", "Bangladesh", "Barbados", "Belarus", "Belgium",
  "Belize", "Benin", "Bhutan", "Bolivia", "Bosnia and Herzegovina", "Botswana", "Brazil", "Brunei", "Bulgaria",
  "Burkina Faso", "Burundi", "Cabo Verde", "Cambodia", "Cameroon", "Canada", "Central African Republic", "Chad",
  "Chile", "China", "Colombia", "Comoros", "Congo", "Costa Rica", "Côte d'Ivoire", "Croatia", "Cuba", "Cyprus",
  "Czech Republic", "Denmark", "Djibouti", "Dominica", "Dominican Republic", "Ecuador", "Egypt", "El Salvador",
  "Equatorial Guinea", "Eritrea", "Estonia", "Eswatini", "Ethiopia", "Fiji", "Finland", "France", "Gabon", "Gambia",
  "Georgia", "Germany", "Ghana", "Greece", "Grenada", "Guatemala", "Guinea", "Guinea-Bissau", "Guyana", "Haiti",
  "Honduras", "Hungary", "Iceland", "India", "Indonesia", "Iran", "Iraq", "Ireland", "Israel", "Italy", "Jamaica",
  "Japan", "Jordan", "Kazakhstan", "Kenya", "Kiribati", "Kuwait", "Kyrgyzstan", "Laos", "Latvia", "Lebanon",
  "Lesotho", "Liberia", "Libya", "Liechtenstein", "Lithuania", "Luxembourg", "Madagascar", "Malawi", "Malaysia",
  "Maldives", "Mali", "Malta", "Marshall Islands", "Mauritania", "Mauritius", "Mexico", "Micronesia", "Moldova",
  "Monaco", "Mongolia", "Montenegro", "Morocco", "Mozambique", "Myanmar", "Namibia", "Nauru", "Nepal", "Netherlands",
  "New Zealand", "Nicaragua", "Niger", "Nigeria", "North Korea", "North Macedonia", "Norway", "Oman", "Pakistan",
  "Palau", "Palestine", "Panama", "Papua New Guinea", "Paraguay", "Peru", "Philippines", "Poland", "Portugal",
  "Qatar", "Romania", "Russia", "Rwanda", "Saint Kitts and Nevis", "Saint Lucia", "Saint Vincent and the Grenadines",
  "Samoa", "San Marino", "Sao Tome and Principe", "Saudi Arabia", "Senegal", "Serbia", "Seychelles", "Sierra Leone",
  "Singapore", "Slovakia", "Slovenia", "Solomon Islands", "Somalia", "South Africa", "South Korea", "South Sudan",
  "Spain", "Sri Lanka", "Sudan", "Suriname", "Sweden", "Switzerland", "Syria", "Taiwan", "Tajikistan", "Tanzania",
  "Thailand", "Timor-Leste", "Togo", "Tonga", "Trinidad and Tobago", "Tunisia", "Turkey", "Turkmenistan", "Tuvalu",
  "Uganda", "Ukraine", "United Arab Emirates", "United Kingdom", "United States", "Uruguay", "Uzbekistan", "Vanuatu",
  "Vatican City", "Venezuela", "Vietnam", "Yemen", "Zambia", "Zimbabwe"
];

// ───────────────────────────────────────────────────────────────────────────────
// SECONDARY FIREBASE APP
// ───────────────────────────────────────────────────────────────────────────────
let secondaryAuth = null;

function getSecondaryAuth() {
  if (!secondaryAuth) {
    const secondaryApp = initializeApp(firebaseConfig, 'secondaryStudent');
    secondaryAuth = getAuth(secondaryApp);
  }
  return secondaryAuth;
}

// ───────────────────────────────────────────────────────────────────────────────
// HELPER: Raw subscription active check
// ───────────────────────────────────────────────────────────────────────────────
async function isRawSubscriptionActive(schoolId) {
  try {
    const sub = await service.getSubscription(schoolId);
    if (!sub) return false;
    return sub.status === 'active' && sub.locked !== true;
  } catch (err) {
    console.warn('Failed to get raw subscription:', err);
    toast.warning('Unable to verify subscription status. Please refresh.');
    return false;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// Credentials modal
// ───────────────────────────────────────────────────────────────────────────────
function showCredentialsModal(fullName, email, tempPassword) {
  document.getElementById('credentialsModal')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'credentialsModal';
  overlay.style.cssText = `
    position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;
    align-items:center;justify-content:center;z-index:9999;
  `;

  overlay.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:28px 32px;max-width:420px;
                width:90%;box-shadow:0 8px 32px rgba(0,0,0,.18);font-family:inherit;">
      <h3 style="margin:0 0 6px;font-size:1.1rem;color:#1e293b;">
        ✅ Student Account Created
      </h3>
      <p style="margin:0 0 18px;color:#64748b;font-size:.9rem;">
        Share these one-time login credentials with <strong>${escapeHtml(fullName)}</strong>.
        The password should be changed on first login.
      </p>

      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;
                  padding:14px 16px;margin-bottom:18px;font-size:.92rem;">
        <div style="margin-bottom:8px;">
          <span style="color:#64748b;">Email:</span>
          <strong style="margin-left:8px;color:#0f172a;">${escapeHtml(email)}</strong>
        </div>
        <div>
          <span style="color:#64748b;">Temp&nbsp;Password:</span>
          <strong style="margin-left:8px;color:#0f172a;font-family:monospace;letter-spacing:.04em;">
            ${escapeHtml(tempPassword)}
          </strong>
        </div>
      </div>

      <p style="margin:0 0 18px;color:#ef4444;font-size:.82rem;">
        ⚠️ This password will NOT be shown again. Copy it now.
      </p>

      <div style="display:flex;gap:10px;">
        <button id="copyCredsBtn" style="flex:1;padding:9px;border:none;border-radius:8px;
          background:#0ea5e9;color:#fff;font-weight:600;cursor:pointer;font-size:.9rem;">
          📋 Copy Credentials
        </button>
        <button id="closeCredsBtn" style="flex:1;padding:9px;border:1px solid #e2e8f0;
          border-radius:8px;background:#fff;color:#374151;font-weight:600;cursor:pointer;font-size:.9rem;">
          Done
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  document.getElementById('copyCredsBtn').addEventListener('click', () => {
    const text = `Student Login\nEmail: ${email}\nPassword: ${tempPassword}`;
    navigator.clipboard.writeText(text)
      .then(() => toast.success('Credentials copied to clipboard.'))
      .catch(() => toast.error('Copy failed — please copy manually.'));
  });

  document.getElementById('closeCredsBtn').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

// ───────────────────────────────────────────────────────────────────────────────
// Delete confirmation modal
// ───────────────────────────────────────────────────────────────────────────────
function showDeleteConfirmModal(studentName) {
  return new Promise((resolve) => {
    document.getElementById('deleteConfirmModal')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'deleteConfirmModal';
    overlay.style.cssText = `
      position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;
      align-items:center;justify-content:center;z-index:9999;
      font-family:inherit;
    `;

    const safeName = escapeHtml(studentName || 'this student');

    overlay.innerHTML = `
      <div style="background:#fff;border-radius:12px;padding:26px 28px;max-width:440px;
                  width:90%;box-shadow:0 8px 32px rgba(0,0,0,.18);">
        <h3 style="margin:0 0 8px;font-size:1.1rem;color:#b91c1c;">
          ⚠️ Delete Student
        </h3>
        <p style="margin:0 0 14px;color:#334155;font-size:.95rem;line-height:1.5;">
          Are you sure you want to delete <strong>${safeName}</strong>?
        </p>
        <p style="margin:0 0 20px;color:#ef4444;font-size:.85rem;line-height:1.5;">
          All data will be lost and cannot be recovered.
        </p>
        <div style="display:flex;gap:10px;justify-content:flex-end;">
          <button id="cancelDeleteBtn" style="padding:9px 16px;border:1px solid #e2e8f0;
            border-radius:8px;background:#fff;color:#374151;font-weight:600;cursor:pointer;
            font-size:.9rem;">
            Cancel
          </button>
          <button id="confirmDeleteBtn" style="padding:9px 16px;border:none;border-radius:8px;
            background:#dc2626;color:#fff;font-weight:600;cursor:pointer;font-size:.9rem;">
            Delete
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const cleanup = (result) => {
      overlay.remove();
      resolve(result);
    };

    document.getElementById('cancelDeleteBtn').addEventListener('click', () => cleanup(false));
    document.getElementById('confirmDeleteBtn').addEventListener('click', () => cleanup(true));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
  });
}

// ───────────────────────────────────────────────────────────────────────────────
// PAGE INITIALISER
// ───────────────────────────────────────────────────────────────────────────────
export async function initStudentsPage() {
  await protectAdminPage();
  currentSchoolId = await getCurrentSchoolId();
  if (!currentSchoolId) {
    toast.error('School ID missing. Please log out and log in again.');
    return;
  }

  studentForm              = document.getElementById('studentForm');
  modal                    = document.getElementById('studentModal');
  admissionNoInput         = document.getElementById('studentAdmissionNo');
  surnameInput             = document.getElementById('studentSurname');
  firstNameInput           = document.getElementById('studentFirstName');
  otherNameInput           = document.getElementById('studentOtherName');
  emailInput               = document.getElementById('studentEmail');
  levelSelect              = document.getElementById('studentLevel');
  classSelect              = document.getElementById('studentClass');
  subjectsSelect           = document.getElementById('studentSubjects');
  statusSelect             = document.getElementById('studentStatus');
  genderSelect             = document.getElementById('studentGender');
  dobInput                 = document.getElementById('studentDob');
  ageDisplay               = document.getElementById('studentAgeDisplay');
  clubInput                = document.getElementById('studentClub');
  passportInput            = document.getElementById('studentPassport');
  passportPreviewContainer = document.getElementById('passportPreviewContainer');
  passportErrorSpan        = document.getElementById('passportError');
  nationalitySelect        = document.getElementById('studentNationality');
  stateSelect              = document.getElementById('studentState');
  religionSelect           = document.getElementById('studentReligion');
  parentPhoneInput         = document.getElementById('studentParentPhone');

  if (emailInput) {
    originalEmailRequired = emailInput.required === true || emailInput.hasAttribute('required');
  }

  // Inject CBT toggle styles once
  injectCbtToggleStyles();

  // Populate dropdowns
  if (nationalitySelect) {
    nationalitySelect.innerHTML = '<option value="">-- Select Country --</option>';
    COUNTRIES.forEach(country => {
      const opt = document.createElement('option');
      opt.value = country;
      opt.textContent = country;
      nationalitySelect.appendChild(opt);
    });
  }
  if (stateSelect) {
    stateSelect.innerHTML = '<option value="">-- Select State --</option>';
    NIGERIAN_STATES.forEach(state => {
      const opt = document.createElement('option');
      opt.value = state;
      opt.textContent = state;
      stateSelect.appendChild(opt);
    });
  }

  if (levelSelect) {
    levelSelect.innerHTML = `
      <option value="">-- Select Level --</option>
      <option value="nursery">Nursery</option>
      <option value="primary">Primary</option>
      <option value="secondary">Secondary</option>
    `;
  }

  if (!studentForm || !modal || !surnameInput || !firstNameInput || !levelSelect || !classSelect || !subjectsSelect) {
    console.error('Required DOM elements not found');
    toast.error('Page not loaded correctly. Please refresh.');
    return;
  }

  const school = await service.getSchoolById(currentSchoolId);
  if (school) schoolName = school.name || '';

  await loadAllClasses();
  await loadAllSubjects();

  await generateClassFilterButtons();

  document.getElementById('bulkPromoteBtn')?.addEventListener('click', openBulkPromoteModal);

  const filterContainer = document.getElementById('classFilterContainer');
  if (filterContainer) {
    filterContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-btn');
      if (!btn) return;

      filterContainer.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      if (btn.dataset.status) {
        currentFilter = btn.dataset.status; // 'inactive' or 'graduated'
      } else {
        currentFilter = btn.dataset.class || null;
      }

      toggleBulkPromoteButton();
      loadAndDisplayStudents();
    });
  }

  toggleBulkPromoteButton();

  await loadAndDisplayStudents();

  document.getElementById('addStudentBtn')?.addEventListener('click', () => openModal());
  document.querySelector('#studentModal .close-modal')?.addEventListener('click', closeModal);
  document.getElementById('cancelModalBtn')?.addEventListener('click', closeModal);
  studentForm.addEventListener('submit', handleStudentSubmit);

  if (dobInput)      dobInput.addEventListener('change', calculateAndDisplayAge);
  if (passportInput) passportInput.addEventListener('change', handlePassportUpload);

  if (levelSelect) {
    levelSelect.addEventListener('change', async (e) => {
      const level = e.target.value;
      updateEmailRequiredForLevel(level);

      if (level) {
        await loadClassesByLevel(level);
        await loadSubjectsByLevel(level);
        if (classSelect)   classSelect.disabled   = false;
        if (subjectsSelect) subjectsSelect.disabled = false;
      } else {
        if (classSelect) {
          classSelect.innerHTML = '<option value="">-- Select level first --</option>';
          classSelect.disabled = true;
        }
        if (subjectsSelect) {
          subjectsSelect.innerHTML = '<option value="">-- Select level first --</option>';
          subjectsSelect.disabled = true;
        }
      }
    });
  }

  setupSubscriptionUI();
  initSubscriptionListener();
}

// ───────────────────────────────────────────────────────────────────────────────
// CLASS FILTER BUTTONS
// - "All" button (data-class="all") is HIDDEN.
// - First class is auto-selected so the page always shows a class-by-class view.
// ───────────────────────────────────────────────────────────────────────────────
async function generateClassFilterButtons() {
  const container = document.getElementById('classFilterContainer');
  if (!container) return;

  // Hide the "All" button (it still exists in HTML; we just remove it from view)
  const allBtn = container.querySelector('.filter-btn[data-class="all"]');
  if (allBtn) allBtn.style.display = 'none';

  // Remove any previously-added dynamic class buttons
  const existingClassButtons = container.querySelectorAll('.filter-btn[data-class]:not([data-class="all"])');
  existingClassButtons.forEach(btn => btn.remove());

  try {
    const classes = await service.getClassesBySchool(currentSchoolId);
    classes.sort((a, b) => a.name.localeCompare(b.name));

    classes.forEach(cls => {
      const btn = document.createElement('button');
      btn.className = 'filter-btn';
      btn.setAttribute('data-class', cls.name);
      btn.textContent = cls.name;
      container.appendChild(btn);
    });

    // Auto-select the first class (only if we currently have no valid filter)
    if (classes.length === 0) {
      currentFilter = null;
    } else if (!currentFilter || currentFilter === 'all') {
      const firstClassBtn = container.querySelector('.filter-btn[data-class]:not([data-class="all"])');
      if (firstClassBtn) {
        container.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
        firstClassBtn.classList.add('active');
        currentFilter = firstClassBtn.dataset.class;
      }
    }
  } catch (err) {
    console.error('Generate filter buttons error:', err);
    toast.error('Unable to load classes for filters. Please refresh.');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// BULK PROMOTE UI TOGGLE
// ───────────────────────────────────────────────────────────────────────────────
function toggleBulkPromoteButton() {
  const container = document.getElementById('bulkPromoteContainer');
  if (container) {
    const isClassFilter = currentFilter !== null && currentFilter !== 'inactive' && currentFilter !== 'graduated';
    container.style.display = isClassFilter ? 'block' : 'none';
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// STRING HELPERS
// ───────────────────────────────────────────────────────────────────────────────
function capitalizeWords(str) {
  if (!str) return '';
  return str.trim().replace(/\b\w/g, char => char.toUpperCase());
}

function formatFullName(surname, firstName, otherName) {
  const parts = [surname, firstName];
  if (otherName?.trim()) parts.push(otherName);
  return parts.join(' ');
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/[&<>]/g, m =>
    m === '&' ? '&amp;' : m === '<' ? '&lt;' : '&gt;'
  );
}

// ───────────────────────────────────────────────────────────────────────────────
// CLASS & SUBJECT LOADERS
// ───────────────────────────────────────────────────────────────────────────────
async function loadAllClasses() {
  try {
    const classes = await service.getClassesBySchool(currentSchoolId);
    classesMap.clear();
    classes.forEach(cls => classesMap.set(cls.id, { name: cls.name, level: cls.level }));
  } catch (err) {
    console.error('Load classes error:', err);
    toast.error('Unable to load classes. Please refresh the page.');
  }
}

async function loadAllSubjects() {
  try {
    const subjects = await service.getSubjectsBySchool(currentSchoolId);
    subjectsMap.clear();
    subjects.forEach(sub => subjectsMap.set(sub.id, { name: sub.name, level: sub.level }));
  } catch (err) {
    console.error('Load subjects error:', err);
    toast.error('Unable to load subjects. Please refresh the page.');
  }
}

async function loadClassesByLevel(level) {
  if (!level) return;
  showLoader();
  try {
    const classes = await service.getClassesBySchoolAndLevel(currentSchoolId, level.toLowerCase());
    if (!classSelect) return;
    classSelect.innerHTML = '<option value="">Select Class</option>';
    if (classes.length === 0) {
      classSelect.innerHTML = '<option value="">No classes available for this level</option>';
      classSelect.disabled = true;
    } else {
      classes.forEach(cls => {
        const opt = document.createElement('option');
        opt.value = cls.id;
        opt.textContent = cls.name;
        classSelect.appendChild(opt);
      });
      classSelect.disabled = false;
    }
  } catch (err) {
    console.error('Load classes by level error:', err);
    toast.error('Unable to load classes for selected level.');
    if (classSelect) {
      classSelect.innerHTML = '<option value="">Error loading classes</option>';
      classSelect.disabled = true;
    }
  } finally {
    hideLoader();
  }
}

async function loadSubjectsByLevel(level) {
  if (!level) return;
  showLoader();
  try {
    const subjects = await service.getSubjectsByLevel(currentSchoolId, level.toLowerCase());
    if (!subjectsSelect) return;
    subjectsSelect.innerHTML = '';
    if (subjects.length === 0) {
      const opt = document.createElement('option');
      opt.disabled = true;
      opt.textContent = 'No subjects available for this level';
      subjectsSelect.appendChild(opt);
      subjectsSelect.disabled = true;
    } else {
      subjects.forEach(sub => {
        const opt = document.createElement('option');
        opt.value = sub.id;
        opt.textContent = sub.name;
        subjectsSelect.appendChild(opt);
      });
      subjectsSelect.disabled = false;
    }
  } catch (err) {
    console.error('Load subjects by level error:', err);
    toast.error('Unable to load subjects for selected level.');
    if (subjectsSelect) {
      subjectsSelect.innerHTML = '<option value="">Error loading subjects</option>';
      subjectsSelect.disabled = true;
    }
  } finally {
    hideLoader();
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// AGE HELPERS
// ───────────────────────────────────────────────────────────────────────────────
function calculateAge(dobString) {
  if (!dobString) return null;
  const birth = new Date(dobString);
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const m = today.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
  return age;
}

function calculateAndDisplayAge() {
  if (!dobInput || !ageDisplay) return;
  const dob = dobInput.value;
  ageDisplay.textContent = dob ? (calculateAge(dob) ?? 'Invalid date') : '-';
}

// ───────────────────────────────────────────────────────────────────────────────
// ADMISSION NUMBER HELPERS
// ───────────────────────────────────────────────────────────────────────────────
function getSchoolCode() {
  if (!schoolName) return 'XX';
  return schoolName.replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 2);
}

async function getNextSequenceNumber() {
  try {
    const snapshot = await getDocs(
      query(collection(db, 'students'), where('schoolId', '==', currentSchoolId))
    );
    const schoolCode   = getSchoolCode();
    const currentYear  = new Date().getFullYear();
    const pattern      = new RegExp(`^${schoolCode}/${currentYear}/0*(\\d+)$`);
    let maxSeq = 0;
    snapshot.docs.forEach(doc => {
      const no    = doc.data().admissionNumber;
      const match = no?.match(pattern);
      if (match) {
        const seq = parseInt(match[1], 10);
        if (seq > maxSeq) maxSeq = seq;
      }
    });
    return maxSeq + 1;
  } catch (err) {
    console.error('Get next sequence number error:', err);
    toast.error('Unable to generate admission number. Please try again.');
    return 1;
  }
}

async function generateAdmissionNumber() {
  const schoolCode  = getSchoolCode();
  const currentYear = new Date().getFullYear();
  const nextSeq     = await getNextSequenceNumber();
  return `${schoolCode}/${currentYear}/${String(nextSeq).padStart(3, '0')}`;
}

async function isAdmissionNumberUnique(admissionNo, excludeStudentId = null) {
  try {
    if (!admissionNo) return false;
    const snap = await getDocs(
      query(
        collection(db, 'students'),
        where('schoolId', '==', currentSchoolId),
        where('admissionNumber', '==', admissionNo)
      )
    );
    const duplicate = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .find(s => s.id !== excludeStudentId);
    return !duplicate;
  } catch (err) {
    console.error('Check admission number uniqueness error:', err);
    toast.error('Unable to verify admission number. Please try again.');
    return false;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// IMAGE COMPRESSION
// ───────────────────────────────────────────────────────────────────────────────
async function compressAndResizeImage(file, maxSizeKB = 750, targetWidth = 100, targetHeight = 100) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject('Invalid file type. Please upload an image.');
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width, height = img.height;
        if (width > height) {
          if (width > targetWidth) { height = (height * targetWidth) / width; width = targetWidth; }
        } else {
          if (height > targetHeight) { width = (width * targetHeight) / height; height = targetHeight; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        let quality = 0.7;
        let dataUrl = canvas.toDataURL('image/jpeg', quality);
        while (dataUrl.length > maxSizeKB * 1024 && quality > 0.1) {
          quality -= 0.1;
          dataUrl = canvas.toDataURL('image/jpeg', quality);
        }
        if (dataUrl.length > maxSizeKB * 1024) {
          reject(`Image too large after compression. Please upload a smaller image.`);
        } else {
          resolve(dataUrl);
        }
      };
      img.onerror = () => reject('Failed to load image');
      img.src = e.target.result;
    };
    reader.onerror = () => reject('File reading error');
    reader.readAsDataURL(file);
  });
}

async function handlePassportUpload(e) {
  if (!passportErrorSpan || !passportPreviewContainer || !passportInput) return;
  const file = e.target.files[0];
  passportErrorSpan.style.display = 'none';
  passportPreviewContainer.innerHTML = '';
  if (!file) return;

  if (file.size > 800 * 1024) {
    passportErrorSpan.textContent = 'File size exceeds 800KB. Please choose a smaller image.';
    passportErrorSpan.style.display = 'block';
    passportInput.value = '';
    return;
  }

  try {
    const base64 = await compressAndResizeImage(file, 750, 100, 100);
    passportInput.dataset.base64 = base64;
    const imgEl = document.createElement('img');
    imgEl.src = base64;
    imgEl.className = 'passport-preview';
    imgEl.alt = 'Passport Preview';
    passportPreviewContainer.appendChild(imgEl);
  } catch (err) {
    passportErrorSpan.textContent = err;
    passportErrorSpan.style.display = 'block';
    passportInput.value = '';
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// STUDENT LIST DISPLAY — CLASS-BY-CLASS (query-optimised)
// ───────────────────────────────────────────────────────────────────────────────
async function loadAndDisplayStudents() {
  const container = document.getElementById('studentsList');
  if (!container) return;

  if (!currentSchoolId) {
    container.innerHTML = '<p>School ID missing. Please refresh and log in again.</p>';
    toast.error('School ID missing. Please refresh the page.');
    return;
  }

  // No filter → prompt the user
  if (!currentFilter) {
    container.innerHTML = '<p>Please select a class to view students.</p>';
    return;
  }

  let students = [];
  try {
    if (currentFilter === 'inactive' || currentFilter === 'graduated') {
      // Query by status only → reads only matching docs
      const snapshot = await getDocs(
        query(
          collection(db, 'students'),
          where('schoolId', '==', currentSchoolId),
          where('status', '==', currentFilter)
        )
      );
      students = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } else {
      // Class filter — find classId by name then query that class only
      let classId = null;
      for (const [id, data] of classesMap.entries()) {
        if (data.name === currentFilter) { classId = id; break; }
      }
      if (!classId) {
        container.innerHTML = '<p>No students found for this class.</p>';
        return;
      }
      const snapshot = await getDocs(
        query(
          collection(db, 'students'),
          where('schoolId', '==', currentSchoolId),
          where('classId', '==', classId)
        )
      );
      // Active-only (legacy records without `status` default to active)
      students = snapshot.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(s => (s.status || 'active') === 'active');
    }
  } catch (err) {
    console.error('Load and display students error:', err);
    toast.error('Unable to load students. Please refresh the page.');
    container.innerHTML = '<p>Unable to load students. Please refresh.</p>';
    return;
  }

  students.sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  if (students.length === 0) {
    let message = 'No students found';
    if (currentFilter === 'inactive') message = 'No inactive students found.';
    else if (currentFilter === 'graduated') message = 'No graduated students found.';
    else message = `No active students found in ${currentFilter}.`;
    container.innerHTML = `<p>${message}</p>`;
    return;
  }

  // Promote button shown only in First Term
  let isFirstTerm = false;
  try {
    const currentTerm = getCurrentTerm();
    isFirstTerm = currentTerm?.toLowerCase() === 'first term';
  } catch (err) {
    console.warn('Unable to determine current term:', err);
  }

  container.innerHTML = `
    <div class="table-responsive-wrapper">
      <table class="data-table">
        <thead>
          <tr>
            <th>Photo</th>
            <th>Admission No</th>
            <th>Name</th>
            <th>Email</th>
            <th>Class</th>
            <th>Status</th>
            <th>CBT Access</th>
            <th>Locked</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${students.map(student => {
            const className   = classesMap.get(student.classId)?.name ?? 'Unknown';
            const passportSrc = student.passport || '';
            const currentStatus = student.status || 'active';
            const showPromote = isFirstTerm && currentStatus === 'active';
            // cbtAccess: undefined → treated as ON (legacy compat); false → OFF; true → ON
            const cbtOn = student.cbtAccess !== false;
            return `
              <tr>
                <td>
                  ${passportSrc
                    ? `<img src="${passportSrc}" class="student-passport" alt="passport"
                            style="width:40px;height:40px;object-fit:cover;border-radius:50%;">`
                    : '<div class="student-passport" style="width:40px;height:40px;background:#e2e8f0;border-radius:50%;"></div>'}
                  </td>
                  <td>${escapeHtml(student.admissionNumber || '—')}</td>
                  <td>${escapeHtml(student.name)}</td>
                  <td>${escapeHtml(student.email || '—')}</td>
                  <td>${escapeHtml(className)}</td>
                  <td>
                  <select class="status-select" data-id="${student.id}" data-current="${currentStatus}">
                    <option value="active"    ${currentStatus === 'active'    ? 'selected' : ''}>Active</option>
                    <option value="inactive"  ${currentStatus === 'inactive'  ? 'selected' : ''}>Inactive</option>
                    <option value="graduated" ${currentStatus === 'graduated' ? 'selected' : ''}>Graduated</option>
                  </select>
                </td>
                  <td>
                    <label class="cbt-access-toggle" title="${cbtOn ? 'Click to deny CBT access' : 'Click to grant CBT access'}">
                      <input type="checkbox" class="cbt-access-checkbox" data-id="${student.id}" ${cbtOn ? 'checked' : ''}>
                      <span class="cbt-toggle-slider"></span>
                    </label>
                  </td>
                  <td>${student.locked ? 'Yes' : 'No'}</td>
                  <td>
                  <button class="btn-secondary" onclick="window.editStudent('${student.id}')">Edit</button>
                  <button class="btn-danger"    onclick="window.deleteStudent('${student.id}')">Delete</button>
                  ${showPromote ? `<button class="btn-promote" onclick="window.promoteStudent('${student.id}')">Promote</button>` : ''}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  // ── Status select handlers ──
  document.querySelectorAll('.status-select').forEach(select => {
    select.addEventListener('change', async () => {
      const studentId = select.getAttribute('data-id');
      const newStatus = select.value;
      const studentDoc = await service.getStudentById(studentId);
      const className  = classesMap.get(studentDoc?.classId)?.name ?? '';

      if (newStatus === 'graduated') {
        if (!['Primary 6', 'JSS 3', 'SSS 3'].includes(className)) {
          toast.error('Graduated status can only be set for final year classes (Primary 6, JSS 3, or SSS 3).');
          select.value = select.getAttribute('data-current');
          return;
        }
      }
      showLoader();
      try {
        await service.updateStudent(studentId, { status: newStatus, updatedAt: new Date() });
        invalidateStudentCaches();
        select.setAttribute('data-current', newStatus);
        await loadAndDisplayStudents();
        toast.success('Student status updated.');
      } catch (err) {
        console.error('Status update error:', err);
        toast.error('Failed to update student status. Please try again.');
      } finally {
        hideLoader();
      }
    });
  });

  // ── CBT Access toggle handlers ──
  document.querySelectorAll('.cbt-access-checkbox').forEach(checkbox => {
    checkbox.addEventListener('change', async (e) => {
      const studentId = checkbox.getAttribute('data-id');
      const newValue = checkbox.checked; // true = ON, false = OFF
      checkbox.disabled = true;
      try {
        // updateDoc creates the `cbtAccess` field if it doesn't exist yet.
        await updateDoc(doc(db, 'students', studentId), {
          cbtAccess: newValue,
          updatedAt: new Date()
        });
        invalidateStudentCaches();
        toast.success(newValue ? 'CBT access granted.' : 'CBT access denied.');
      } catch (err) {
        console.error('Toggle CBT access error:', err);
        checkbox.checked = !newValue; // revert UI
        toast.error('Failed to update CBT access. Please try again.');
      } finally {
        checkbox.disabled = false;
      }
    });
  });

  window.editStudent = (id) => openModal(id);

  // ── DELETE STUDENT ──
  window.deleteStudent = async (id) => {
    const studentForModal = students.find(s => s.id === id);
    const studentDisplayName = studentForModal?.name || 'this student';

    const confirmed = await showDeleteConfirmModal(studentDisplayName);
    if (!confirmed) return;

    showLoader();

    try {
      let studentUid = null;
      try {
        const studentData = await service.getStudentById(id);
        studentUid = studentData?.uid || null;
      } catch (fetchErr) {
        console.warn('[Delete Student] Could not fetch student before deletion:', fetchErr);
      }

      let mainDeleteSucceeded = false;
      try {
        await service.deleteStudent(id);
        mainDeleteSucceeded = true;
      } catch (deleteErr) {
        console.error('[Delete Student] Failed to delete student document:', deleteErr);
        toast.error('Failed to delete student. Please try again.');
      }

      if (!mainDeleteSucceeded) return;

      const cleanupIssues = [];

      try {
        const { collection, getDocs, query, where, deleteDoc } = await import('https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js');
        const { db: localDb } = await import('./firebase-config.js');

        try {
          const scoresSnap = await getDocs(query(collection(localDb, 'scores'), where('studentId', '==', id)));
          for (const d of scoresSnap.docs) await deleteDoc(d.ref);
        } catch (scoresErr) {
          cleanupIssues.push('scores');
          console.error('[Delete Student] Cleanup scores failed:', scoresErr);
        }

        try {
          const reportsSnap = await getDocs(query(collection(localDb, 'reports'), where('studentId', '==', id)));
          for (const d of reportsSnap.docs) await deleteDoc(d.ref);
        } catch (reportsErr) {
          cleanupIssues.push('reports');
          console.error('[Delete Student] Cleanup reports failed:', reportsErr);
        }
      } catch (importErr) {
        cleanupIssues.push('related data');
        console.error('[Delete Student] Could not load cleanup helpers:', importErr);
      }

      if (studentUid) {
        try {
          await updateDoc(doc(db, 'users', studentUid), { disabled: true, disabledAt: new Date() });
        } catch (userErr) {
          cleanupIssues.push('user account');
          console.error('[Delete Student] Disabling user account failed:', userErr);
        }
      }

      invalidateStudentCaches();
      await loadAndDisplayStudents();

      if (cleanupIssues.length === 0) {
        toast.success('Student and all associated data deleted successfully.');
      } else {
        toast.success('Student deleted successfully. (Some related data may need manual cleanup.)');
        console.warn('[Delete Student] Cleanup issues (main delete succeeded):', cleanupIssues);
      }
    } finally {
      hideLoader();
    }
  };

  window.promoteStudent = (id) => openPromoteModal(id);
}

// ───────────────────────────────────────────────────────────────────────────────
// PROMOTE — individual
// ───────────────────────────────────────────────────────────────────────────────
async function openPromoteModal(studentId) {
  const classes = Array.from(classesMap.entries()).map(([id, data]) => ({ id, ...data }));
  classes.sort((a, b) => a.name.localeCompare(b.name));

  const overlay = document.createElement('div');
  overlay.id = 'promoteModal';
  overlay.style.cssText = `position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:9998;`;

  overlay.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:24px;max-width:480px;width:90%;box-shadow:0 8px 32px rgba(0,0,0,.18);font-family:inherit;">
      <h3 style="margin:0 0 6px;font-size:1.1rem;color:#1e293b;">Promote Student</h3>
      <p style="margin:0 0 18px;color:#64748b;font-size:.9rem;">Select the new class for this student.</p>
      <div style="max-height:300px;overflow-y:auto;">
        ${classes.map(cls => `
          <button class="promote-class-btn" data-class-id="${cls.id}" style="display:block;width:100%;padding:10px;margin:5px 0;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;text-align:left;">
            ${escapeHtml(cls.name)} (${escapeHtml(cls.level)})
          </button>
        `).join('')}
      </div>
      <button id="closePromoteModalBtn" style="margin-top:15px;padding:8px 16px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;">Cancel</button>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById('closePromoteModalBtn').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

  document.querySelectorAll('.promote-class-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const newClassId = btn.dataset.classId;
      await promoteStudentToClass(studentId, newClassId);
      overlay.remove();
    });
  });
}

async function promoteStudentToClass(studentId, newClassId) {
  showLoader();
  try {
    const classInfo = classesMap.get(newClassId);
    if (!classInfo) {
      toast.error('Selected class not found. Please refresh the page and try again.');
      return;
    }
    const newLevel = classInfo.level || 'primary';
    await updateDoc(doc(db, 'students', studentId), {
      classId: newClassId,
      level: newLevel,
      updatedAt: new Date()
    });
    invalidateStudentCaches();
    toast.success('Student promoted successfully.');
    await loadAndDisplayStudents();
  } catch (err) {
    console.error('Promote student error:', err);
    toast.error('Failed to promote student. Please try again.');
  } finally {
    hideLoader();
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// BULK PROMOTE
// ───────────────────────────────────────────────────────────────────────────────
async function openBulkPromoteModal() {
  if (!currentFilter || currentFilter === 'inactive' || currentFilter === 'graduated') {
    toast.warning('Please select a specific class first.');
    return;
  }

  let currentClassId = null;
  for (const [id, data] of classesMap.entries()) {
    if (data.name === currentFilter) {
      currentClassId = id;
      break;
    }
  }
  if (!currentClassId) {
    toast.error('Current class not found. Please refresh the page.');
    return;
  }

  const classes = Array.from(classesMap.entries())
    .map(([id, data]) => ({ id, ...data }))
    .filter(cls => cls.id !== currentClassId);
  classes.sort((a, b) => a.name.localeCompare(b.name));

  if (classes.length === 0) {
    toast.warning('No other classes available to promote to.');
    return;
  }

  const overlay = document.createElement('div');
  overlay.id = 'bulkPromoteModal';
  overlay.style.cssText = `position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:9998;`;

  overlay.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:24px;max-width:480px;width:90%;box-shadow:0 8px 32px rgba(0,0,0,.18);font-family:inherit;">
      <h3 style="margin:0 0 6px;font-size:1.1rem;color:#1e293b;">Promote Entire Class</h3>
      <p style="margin:0 0 18px;color:#64748b;font-size:.9rem;">
        Move all active students from <strong>${escapeHtml(currentFilter)}</strong> to the selected class below.
      </p>
      <div style="max-height:300px;overflow-y:auto;">
        ${classes.map(cls => `
          <button class="bulk-promote-class-btn" data-class-id="${cls.id}" style="display:block;width:100%;padding:10px;margin:5px 0;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;text-align:left;">
            ${escapeHtml(cls.name)} (${escapeHtml(cls.level)})
          </button>
        `).join('')}
      </div>
      <button id="closeBulkPromoteModalBtn" style="margin-top:15px;padding:8px 16px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;cursor:pointer;">Cancel</button>
    </div>
  `;
  document.body.appendChild(overlay);

  document.getElementById('closeBulkPromoteModalBtn').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

  document.querySelectorAll('.bulk-promote-class-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const newClassId = btn.dataset.classId;
      await promoteClassToNewClass(currentClassId, newClassId);
      overlay.remove();
    });
  });
}

async function promoteClassToNewClass(currentClassId, newClassId) {
  showLoader();
  try {
    const newClassInfo = classesMap.get(newClassId);
    if (!newClassInfo) {
      toast.error('Target class not found. Please refresh the page and try again.');
      return;
    }

    const students = await service.getStudentsByClass(currentSchoolId, currentClassId);
    const activeStudents = students.filter(s => (s.status || 'active') === 'active');

    if (activeStudents.length === 0) {
      toast.warning('No active students found in this class to promote.');
      return;
    }

    let successCount = 0;
    let failCount = 0;
    for (const student of activeStudents) {
      try {
        await service.updateStudent(student.id, {
          classId: newClassId,
          level: newClassInfo.level || 'primary',
          updatedAt: new Date()
        });
        invalidateStudentCaches();
        successCount++;
      } catch (err) {
        console.error(`Failed to promote student ${student.id}:`, err);
        failCount++;
      }
    }

    if (failCount === 0) {
      toast.success(`Successfully promoted ${successCount} student(s) to ${newClassInfo.name}.`);
    } else {
      toast.warning(`Promoted ${successCount} student(s), but ${failCount} failed. Please check and retry.`);
    }

    await loadAndDisplayStudents();
  } catch (err) {
    console.error('Bulk promote class error:', err);
    toast.error('Failed to promote class. Please try again.');
  } finally {
    hideLoader();
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// MODAL OPEN / CLOSE
// ───────────────────────────────────────────────────────────────────────────────
function openModal(studentId = null) {
  editingStudentId = studentId;
  const modalTitle = document.getElementById('modalTitle');
  if (!modalTitle) return;

  studentForm.reset();
  if (passportPreviewContainer) passportPreviewContainer.innerHTML = '';
  if (passportErrorSpan)        passportErrorSpan.style.display = 'none';
  if (passportInput)            passportInput.dataset.base64 = '';
  if (ageDisplay)               ageDisplay.textContent = '-';
  if (genderSelect)             genderSelect.value = '';
  if (dobInput)                 dobInput.value = '';
  if (clubInput)                clubInput.value = '';
  if (admissionNoInput)         admissionNoInput.value = '';
  if (levelSelect)              levelSelect.value = '';
  if (nationalitySelect)        nationalitySelect.value = '';
  if (stateSelect)              stateSelect.value = '';
  if (religionSelect)           religionSelect.value = '';
  if (parentPhoneInput)         parentPhoneInput.value = '';

  if (classSelect) {
    classSelect.innerHTML = '<option value="">-- Select level first --</option>';
    classSelect.disabled = true;
  }
  if (subjectsSelect) {
    subjectsSelect.innerHTML = '<option value="">-- Select level first --</option>';
    subjectsSelect.disabled = true;
  }

  updateEmailRequiredForLevel('');

  if (studentId) {
    modalTitle.textContent = 'Edit Student';
    loadStudentData(studentId);
  } else {
    modalTitle.textContent = 'Add Student';
    if (statusSelect) statusSelect.value = 'active';
  }
  if (modal) modal.style.display = 'flex';
}

async function loadStudentData(studentId) {
  try {
    const student = await service.getStudentById(studentId);
    if (!student) return;

    if (admissionNoInput) admissionNoInput.value = student.admissionNumber || '';
    const nameParts = (student.name || '').split(' ');
    if (surnameInput)   surnameInput.value   = nameParts[0] || '';
    if (firstNameInput) firstNameInput.value = nameParts[1] || '';
    if (otherNameInput) otherNameInput.value = nameParts.slice(2).join(' ') || '';
    if (emailInput)     emailInput.value     = student.email || '';

    const studentLevel = (student.level || 'secondary').toLowerCase();
    if (levelSelect) levelSelect.value = studentLevel;

    updateEmailRequiredForLevel(studentLevel);

    if (studentLevel) {
      await loadClassesByLevel(studentLevel);
      await loadSubjectsByLevel(studentLevel);
      if (classSelect)   classSelect.disabled   = false;
      if (subjectsSelect) subjectsSelect.disabled = false;
      if (classSelect && student.classId) classSelect.value = student.classId;
      const subjectIds = student.subjects || [];
      if (subjectsSelect) {
        Array.from(subjectsSelect.options).forEach(opt => {
          opt.selected = subjectIds.includes(opt.value);
        });
      }
    }

    if (statusSelect) statusSelect.value = student.status || 'active';
    if (genderSelect) genderSelect.value = student.gender || '';
    if (dobInput)     dobInput.value     = student.dob || '';
    if (clubInput)    clubInput.value    = student.club || '';
    if (student.dob)     calculateAndDisplayAge();

    if (nationalitySelect) nationalitySelect.value = student.nationality || '';
    if (stateSelect) stateSelect.value = student.state || '';
    if (religionSelect) religionSelect.value = student.religion || '';
    if (parentPhoneInput) parentPhoneInput.value = student.parentPhone || '';

    if (student.passport && passportPreviewContainer) {
      const imgEl = document.createElement('img');
      imgEl.src = student.passport;
      imgEl.className = 'passport-preview';
      imgEl.alt = 'Passport';
      passportPreviewContainer.appendChild(imgEl);
      if (passportInput) passportInput.dataset.base64 = student.passport;
    }
  } catch (err) {
    console.error('Load student data error:', err);
    toast.error('Failed to load student data. Please refresh.');
  }
}

function closeModal() {
  if (modal) modal.style.display = 'none';
  editingStudentId = null;
  studentForm.reset();
  if (passportPreviewContainer) passportPreviewContainer.innerHTML = '';
  if (passportInput)            passportInput.dataset.base64 = '';
  updateEmailRequiredForLevel('');
}

// ───────────────────────────────────────────────────────────────────────────────
// FORM SUBMIT — CREATE / UPDATE STUDENT
// ───────────────────────────────────────────────────────────────────────────────
async function handleStudentSubmit(e) {
  e.preventDefault();

  let admissionNumber = admissionNoInput?.value.trim() ?? '';
  const surname   = capitalizeWords(surnameInput?.value   ?? '');
  const firstName = capitalizeWords(firstNameInput?.value ?? '');
  const otherName = capitalizeWords(otherNameInput?.value ?? '');
  const fullName  = formatFullName(surname, firstName, otherName);
  const level     = (levelSelect?.value ?? '').toLowerCase();
  const classId   = classSelect?.value ?? '';
  const selectedSubjects = Array.from(subjectsSelect?.selectedOptions ?? []).map(o => o.value);
  const status  = statusSelect?.value ?? 'active';
  const gender  = genderSelect?.value ?? '';
  const dob     = dobInput?.value ?? '';
  const club    = clubInput?.value.trim() || null;
  const passport = passportInput?.dataset.base64 || null;
  const nationality = nationalitySelect?.value ?? '';
  const state = stateSelect?.value ?? '';
  const religion = religionSelect?.value ?? '';
  const parentPhone = parentPhoneInput?.value.trim() ?? '';

  const isLowerLevel   = (level === 'nursery' || level === 'primary');
  const emailFromInput = emailInput?.value.trim() ?? '';
  const email          = isLowerLevel ? '' : emailFromInput;

  if (!surname || !firstName || !classId || !gender || !dob || !level) {
    toast.error('Please fill in all required fields (Surname, First Name, Level, Class, Gender, Date of Birth).');
    return;
  }
  if (level === 'secondary' && !emailFromInput) {
    toast.error('Email is required for Secondary level students.');
    return;
  }
  if (!nationality || !state || !religion || !parentPhone) {
    toast.error('Please fill in Nationality, State, Religion and Parent Phone.');
    return;
  }
  const age = calculateAge(dob);
  if (age === null || age < 0 || age > 100) {
    toast.error('Please enter a valid date of birth.');
    return;
  }
  if (!admissionNumber) admissionNumber = await generateAdmissionNumber();
  const isUnique = await isAdmissionNumberUnique(admissionNumber, editingStudentId);
  if (!isUnique) {
    toast.error(`Admission number "${admissionNumber}" already exists. Please use a different one.`);
    return;
  }

  const lockedValue = true;
  const timestamp = new Date();

  const studentBaseData = {
    admissionNumber: admissionNumber || '',
    surname,
    firstName,
    otherName: otherName || null,
    name: fullName,
    email: email || '',
    level: level || 'secondary',
    classId: classId || '',
    subjects: Array.isArray(selectedSubjects) ? selectedSubjects : [],
    status: status || 'active',
    gender: gender || '',
    dob: dob || '',
    club: club || null,
    passport: passport || null,
    schoolId: currentSchoolId,
    updatedAt: timestamp,
    subscriptionCovered: false,
    nationality: nationality || '',
    state: state || '',
    religion: religion || '',
    parentPhone: parentPhone || ''
  };
  if (!editingStudentId) {
    studentBaseData.locked = lockedValue;
    studentBaseData.createdAt = timestamp;
    // NEW: New students start with CBT access DENIED — admin must explicitly enable.
    studentBaseData.cbtAccess = false;
  }

  if (!currentSchoolId) {
    toast.error('School ID missing. Please refresh the page and log in again.');
    return;
  }

  showLoader();
  try {
    if (editingStudentId) {
      delete studentBaseData.locked;
      delete studentBaseData.cbtAccess; // do not overwrite cbtAccess on edit
      logStep('update:start', { id: editingStudentId });
      await updateDoc(doc(db, 'students', editingStudentId), studentBaseData);
      logStep('update:success', { id: editingStudentId });

      invalidateStudentCaches();
      toast.success('Student updated successfully.');
      closeModal();
      await loadAndDisplayStudents();
      return;
    }

    const shouldCreateAuth = (level === 'secondary') && Boolean(emailFromInput);

    if (shouldCreateAuth) {
      const secondaryAuthInstance = getSecondaryAuth();
      const defaultPassword = '$Acadex123';
      let uid = null;

      try {
        logStep('step1:create-auth', { email: emailFromInput });
        const userCredential = await createUserWithEmailAndPassword(
          secondaryAuthInstance, emailFromInput, defaultPassword
        );
        uid = userCredential.user.uid;
        logStep('step1:create-auth:success', { uid });
      } catch (authError) {
        if (authError.code === 'auth/email-already-in-use') {
          logStep('step1:recover-auth:start', { email: emailFromInput });
          try {
            const cred = await signInWithEmailAndPassword(
              secondaryAuthInstance, emailFromInput, defaultPassword
            );
            uid = cred.user.uid;
            logStep('step1:recover-auth:success', { uid });
            toast.warning('Recovered an existing login account. Completing student record…');
          } catch (signinErr) {
            console.error('Recovery sign-in failed:', signinErr);
            toast.error(
              'A login account already exists for this email but could not be recovered. ' +
              'Please use a different email, or reset the existing account.'
            );
            return;
          }
        } else {
          console.error('Student Auth creation error:', authError);
          toast.error(`Failed to create login account (${authError.code || 'unknown'}).`);
          return;
        }
      }

      if (!uid) {
        toast.error('Could not obtain a user ID. Please try again.');
        return;
      }

      const studentDocData = { ...studentBaseData, uid };
      try {
        logStep('step2:write-student', { uid, classId, schoolId: currentSchoolId, locked: true });
        await setDoc(doc(db, 'students', uid), studentDocData, { merge: true });
        logStep('step2:write-student:success', { uid });
      } catch (studentWriteErr) {
        console.error('Student document write failed:', studentWriteErr);
        try { await firebaseSignOut(secondaryAuthInstance); } catch (_) {}
        toast.error(
          `Failed to save student data to database (${studentWriteErr.code || 'unknown'}). ` +
          `Click Save again — the system will recover the existing login and retry.`
        );
        return;
      }

      const userDocData = {
        uid,
        email: emailFromInput,
        role: 'student',
        schoolId: currentSchoolId,
        fullName: fullName,
        studentId: uid,
        classId,
        level,
        createdAt: serverTimestamp(),
      };
      try {
        logStep('step3:write-user', { uid });
        await setDoc(doc(db, 'users', uid), userDocData, { merge: true });
        logStep('step3:write-user:success', { uid });
      } catch (userErr) {
        console.error('User document write failed:', userErr);
        toast.warning('Student saved, but login profile could not be created. Please contact support.');
      }

      invalidateStudentCaches();
      await handleNewStudentAddition(currentSchoolId, 1);
      showCredentialsModal(fullName, emailFromInput, defaultPassword);

    } else {
      try {
        const newStudentRef = doc(collection(db, 'students'));
        const studentDocData = { ...studentBaseData, uid: null, email: '' };
        logStep('nursery-primary:write-student', {
          autoId: newStudentRef.id,
          classId,
          schoolId: currentSchoolId,
          locked: true
        });
        await setDoc(newStudentRef, studentDocData);
        logStep('nursery-primary:write-student:success', { id: newStudentRef.id });

        invalidateStudentCaches();
        await handleNewStudentAddition(currentSchoolId, 1);
      } catch (err) {
        console.error('Nursery/Primary student save failed:', err);
        toast.error(
          `Failed to save student (${err.code || 'unknown'}). Please try again.`
        );
        return;
      }
    }

    closeModal();
    await loadAndDisplayStudents();

  } catch (error) {
    console.error('Save student error:', error);
    toast.error('Failed to save student. Please try again.');
  } finally {
    hideLoader();
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION PAYMENT BANNER
// ───────────────────────────────────────────────────────────────────────────────
function injectSubscriptionUI() {
  if (!document.getElementById('paymentBannerContainer')) {
    const contentDiv = document.querySelector('.content');
    if (contentDiv) {
      const paymentDiv = document.createElement('div');
      paymentDiv.id = 'paymentBannerContainer';
      paymentDiv.style.margin = '16px 0';
      contentDiv.insertBefore(paymentDiv, contentDiv.firstChild);
    }
  }
}

function showPaymentBanner() {
  const container = document.getElementById('paymentBannerContainer');
  if (!container) return;
  document.getElementById('paymentBanner')?.remove();

  const banner = document.createElement('div');
  banner.id = 'paymentBanner';
  banner.className = 'payment-banner';
  banner.innerHTML = `
    <div class="payment-banner-content">
      <h3>💰 Activate Your Subscription</h3>
      <p>Pay securely online with your ATM card via Paystack, or contact us on WhatsApp for assistance.</p>
    </div>
    <div class="payment-buttons">
      <button id="paystackPaymentBtn" class="paystack-btn">💳 Pay Now (Card/Online)</button>
      <a id="whatsappLink"
         href="https://wa.me/2349044784225?text=Hello%20Acadex%2C%20I%20want%20to%20renew%20my%20subscription"
         target="_blank" class="whatsapp-btn">
        <svg class="whatsapp-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"
             width="18" height="18" fill="currentColor">
          <path d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-5.46-4.45-9.91-9.91-9.91zm0 2c4.4 0 7.91 3.51 7.91 7.91 0 4.4-3.51 7.91-7.91 7.91-1.43 0-2.78-.38-3.97-1.07l-.6-.34-3.11.82.83-3.04-.34-.6c-.7-1.2-1.07-2.55-1.07-3.97 0-4.4 3.51-7.91 7.91-7.91zM8.53 7.5c-.18 0-.48.07-.73.33-.26.26-.95.93-.95 2.28 0 1.35.98 2.66 1.12 2.84.14.18 1.88 2.98 4.56 4.07.64.26 1.14.42 1.53.54.64.2 1.22.17 1.68.1.51-.08 1.57-.64 1.79-1.26.22-.62.22-1.15.15-1.26-.07-.11-.26-.18-.55-.31-.29-.13-1.7-.84-1.96-.94-.26-.1-.45-.15-.64.15-.19.3-.73.94-.9 1.13-.17.19-.34.21-.63.07-.29-.13-1.22-.45-2.32-1.43-.86-.76-1.44-1.7-1.61-1.99-.17-.29-.02-.45.13-.59.13-.13.29-.34.44-.51.14-.17.19-.29.29-.48.1-.19.05-.36-.03-.51-.08-.15-.64-1.54-.88-2.11-.23-.56-.46-.48-.64-.49h-.55z"/>
        </svg>
        09044784225 (WhatsApp)
      </a>
    </div>
  `;
  container.appendChild(banner);

  document.getElementById('paystackPaymentBtn')?.addEventListener('click', async () => {
    const ref = 'PAY-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5);
    await setDoc(doc(db, 'paymentReferences', ref), {
      schoolId: currentSchoolId,
      amount: 0,
      reason: 'renewal',
      createdAt: new Date(),
      status: 'pending',
      reference: ref
    });
    window.open(`https://paystack.shop/pay/fmj267paou?reference=${ref}`, '_blank');
  });
}

function hidePaymentBanner() {
  document.getElementById('paymentBanner')?.remove();
}

async function setupSubscriptionUI() {
  injectSubscriptionUI();
  hidePaymentBanner();
}

async function initSubscriptionListener() {
  if (!currentSchoolId) return;
  if (unsubscribeSub) unsubscribeSub();

  unsubscribeSub = service.subscribeToSubscription(currentSchoolId, (subData) => {
    if (!subData) {
      showPaymentBanner();
      return;
    }
    if (subData.status === 'active' && subData.locked === false) {
      hidePaymentBanner();
    } else {
      showPaymentBanner();
    }
  });
}