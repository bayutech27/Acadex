// plan.js – Subscription management
// Dual pricing: Nursery/Primary ₦700 default, Secondary ₦1000 default.
// Per-school overrides: costNurseryPrimary, costSecondary.
// Per-band access control: bandStatus.nurseryPrimary.active, bandStatus.secondary.active.
// All counts DERIVED from student.level.
//
// FIX: markStudentsAsCovered and renewSubscriptionForCurrentTerm now fetch ALL students
//      for the school and filter in memory, so LEGACY students with missing `status` /
//      `subscriptionCovered` / `createdAt` fields are included (previously excluded by
//      composite `where` filters, leaving them permanently pending).

import * as service from './service.js';
import {
  doc, updateDoc, setDoc, collection, query, where, getDocs,
  writeBatch, getDoc
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { db } from './firebase-config.js';
import { toast } from './error-handler.js';

const SUBSCRIPTION_DOC_ID = 'current';

export const BAND_NURSERY_PRIMARY = 'nurseryPrimary';
export const BAND_SECONDARY       = 'secondary';

export const COST_NURSERY_PRIMARY = 700;
export const COST_SECONDARY       = 1000;

const PLAN_FOR_ACTIVE  = 'premium';
const PLAN_FOR_EXPIRED = 'freemium';
function getPlanForStatus(status) {
  return status === 'active' ? PLAN_FOR_ACTIVE : PLAN_FOR_EXPIRED;
}

// ───────────────────────────────────────────────────────────────────────────────
// BAND HELPERS
// ───────────────────────────────────────────────────────────────────────────────
export function getBandFromLevel(level) {
  const lvl = String(level || '').toLowerCase();
  if (lvl === 'nursery' || lvl === 'primary') return BAND_NURSERY_PRIMARY;
  return BAND_SECONDARY;
}

export function getBandLabel(band) {
  return band === BAND_NURSERY_PRIMARY ? 'Nursery/Primary' : 'Secondary';
}

function resolveBandPriceFromSub(sub, band) {
  if (sub) {
    if (band === BAND_NURSERY_PRIMARY &&
        typeof sub.costNurseryPrimary === 'number' && sub.costNurseryPrimary > 0) {
      return sub.costNurseryPrimary;
    }
    if (band === BAND_SECONDARY &&
        typeof sub.costSecondary === 'number' && sub.costSecondary > 0) {
      return sub.costSecondary;
    }
  }
  return band === BAND_NURSERY_PRIMARY ? COST_NURSERY_PRIMARY : COST_SECONDARY;
}

export async function getBandPrice(schoolId, band, subData = null) {
  const sub = subData || await getSubscriptionStatus(schoolId);
  return resolveBandPriceFromSub(sub, band);
}

export async function getBandPricing(schoolId, subData = null) {
  const sub = subData || await getSubscriptionStatus(schoolId);
  return {
    nurseryPrimary: resolveBandPriceFromSub(sub, BAND_NURSERY_PRIMARY),
    secondary:      resolveBandPriceFromSub(sub, BAND_SECONDARY)
  };
}

// ───────────────────────────────────────────────────────────────────────────────
// BAND SUMMARY
// ───────────────────────────────────────────────────────────────────────────────
export async function getBandSummary(schoolId, subData = null) {
  const sub = subData || await getSubscriptionStatus(schoolId);
  const npPrice  = resolveBandPriceFromSub(sub, BAND_NURSERY_PRIMARY);
  const secPrice = resolveBandPriceFromSub(sub, BAND_SECONDARY);

  const summary = {
    nurseryPrimary: { total: 0, active: 0, covered: 0, pending: 0, costPerStudent: npPrice },
    secondary:      { total: 0, active: 0, covered: 0, pending: 0, costPerStudent: secPrice },
    totalDue: 0,
    totalPendingDue: 0
  };
  try {
    const snap = await getDocs(query(collection(db, 'students'), where('schoolId', '==', schoolId)));
    snap.forEach(docSnap => {
      const data = docSnap.data();
      const band = getBandFromLevel(data.level);
      const isActive  = (data.status || 'active') === 'active';
      const isCovered = data.subscriptionCovered === true;
      summary[band].total++;
      if (!isActive) return;
      summary[band].active++;
      if (isCovered) summary[band].covered++;
      else summary[band].pending++;
    });
    summary.totalDue =
      summary.nurseryPrimary.covered * npPrice +
      summary.secondary.covered * secPrice;
    summary.totalPendingDue =
      summary.nurseryPrimary.pending * npPrice +
      summary.secondary.pending * secPrice;
    return summary;
  } catch (err) {
    console.error('Get band summary error:', err);
    return summary;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// SUBSCRIPTION STATUS
// ───────────────────────────────────────────────────────────────────────────────
export async function getSubscriptionStatus(schoolId) {
  try {
    return await service.getSubscription(schoolId);
  } catch (err) {
    console.error('Get subscription status error:', err);
    toast.error('Unable to check subscription status. Please refresh the page.');
    return null;
  }
}

export async function getSubscriptionDisplayStatus(schoolId) {
  const sub = await getSubscriptionStatus(schoolId);
  if (!sub) return 'expired';
  if (sub.locked === true) return 'expired';
  return sub.status === 'active' ? 'active' : 'expired';
}

export async function isSubscriptionActive(schoolId) {
  const sub = await getSubscriptionStatus(schoolId);
  if (!sub) return false;
  if (sub.status !== 'active') return false;
  if (sub.locked === true) return false;

  if (sub.endDate) {
    const endDate = sub.endDate.toDate ? sub.endDate.toDate() : new Date(sub.endDate);
    if (endDate < new Date()) return false;
  }

  const { getCurrentTerm, getCurrentSession, initAcademicCalendar } = await import('./academic-calendar.js');
  await initAcademicCalendar();
  let currentTerm, currentSession;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      currentTerm = getCurrentTerm();
      currentSession = getCurrentSession();
      break;
    } catch (e) {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  if (!currentTerm || !currentSession) return false;
  if (sub.term !== currentTerm || sub.session !== currentSession) return false;

  return true;
}

export async function getBandStatusFlags(schoolId, subData = null) {
  const sub = subData || await getSubscriptionStatus(schoolId);
  if (!sub) return { nurseryPrimary: false, secondary: false };
  const schoolActive = sub.status === 'active' && sub.locked !== true;
  if (!schoolActive) return { nurseryPrimary: false, secondary: false };
  const bs = sub.bandStatus || {};
  return {
    nurseryPrimary: bs.nurseryPrimary?.active !== false,
    secondary:      bs.secondary?.active      !== false
  };
}

export async function isBandActive(schoolId, band) {
  if (!band) return false;
  const flags = await getBandStatusFlags(schoolId);
  return flags[band] === true;
}

export async function canEnterScores(schoolId) {
  return await isSubscriptionActive(schoolId);
}

export async function enforceAccessGuard(user, schoolId) {
  if (user.role === 'super-admin') return { allowed: true };
  const active = await isSubscriptionActive(schoolId);
  if (!active) {
    return { allowed: false, reason: 'subscription_expired', onboardingOnly: true };
  }
  return { allowed: true };
}

// ───────────────────────────────────────────────────────────────────────────────
// PLAN ↔ STATUS SYNC
// ───────────────────────────────────────────────────────────────────────────────
export async function syncPlanWithStatus(schoolId) {
  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
    const subSnap = await getDoc(subRef);
    if (!subSnap.exists()) return;
    const data = subSnap.data();
    const status = (data.status || '').toString().toLowerCase();
    const expectedPlan = getPlanForStatus(status);
    if (data.plan !== expectedPlan) {
      await updateDoc(subRef, { plan: expectedPlan, lastUpdated: new Date() });
    }
  } catch (err) {
    console.error('syncPlanWithStatus error:', err);
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// LOCK / UNLOCK
// ───────────────────────────────────────────────────────────────────────────────
export async function lockSchool(schoolId) {
  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
    await updateDoc(subRef, {
      locked: true,
      status: 'expired',
      plan: PLAN_FOR_EXPIRED,
      lastUpdated: new Date()
    });
    console.log(`School ${schoolId} locked`);
  } catch (err) {
    console.error('Lock school error:', err);
    toast.error('Failed to lock subscription. Please try again.');
  }
}

export async function unlockSchool(schoolId) {
  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
    const subSnap = await getDoc(subRef);
    const existing = subSnap.exists() ? subSnap.data() : {};
    const updateData = {
      locked: false,
      status: 'active',
      plan: PLAN_FOR_ACTIVE,
      lastUpdated: new Date()
    };
    if (!existing.bandStatus) {
      updateData.bandStatus = {
        nurseryPrimary: { active: true },
        secondary:      { active: true }
      };
    }
    await updateDoc(subRef, updateData);
    console.log(`School ${schoolId} unlocked`);
  } catch (err) {
    console.error('Unlock school error:', err);
    toast.error('Failed to unlock subscription. Please try again.');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// COST CALCULATION
// ───────────────────────────────────────────────────────────────────────────────
export function calculateSubscriptionCost(arg1, arg2) {
  if (arg1 && typeof arg1 === 'object') {
    const np  = arg1.nurseryPrimary || 0;
    const sec = arg1.secondary      || 0;
    return np * (arg1.nurseryPrimaryPrice || COST_NURSERY_PRIMARY) +
           sec * (arg1.secondaryPrice      || COST_SECONDARY);
  }
  return (arg1 || 0) * (arg2 || COST_SECONDARY);
}

export async function checkSubscription(schoolId) {
  return await getSubscriptionStatus(schoolId);
}

export async function updateSubscriptionAmount(schoolId) {
  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
    const subSnap = await getDoc(subRef);
    if (!subSnap.exists()) return;

    const subData = subSnap.data();
    const summary = await getBandSummary(schoolId, subData);

    await updateDoc(subRef, {
      coveredNurseryPrimary: summary.nurseryPrimary.covered,
      coveredSecondary:      summary.secondary.covered,
      totalAmount:           summary.totalDue,
      pricingMode:           'dual',
      lastUpdated:           new Date()
    });
  } catch (err) {
    console.error('Update subscription amount error:', err);
    toast.warning('Unable to update subscription amount. Please refresh the page.');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// NEW STUDENT ADDITION — NO-OP
// ───────────────────────────────────────────────────────────────────────────────
export async function handleNewStudentAddition(schoolId, studentCount = 1, level = null) {
  return null;
}

// ───────────────────────────────────────────────────────────────────────────────
// APPROVAL — band-scoped
// ───────────────────────────────────────────────────────────────────────────────
export async function approveExtraStudents(schoolId, band, approveCount) {
  try {
    if (!band) {
      console.warn('approveExtraStudents called without band');
      toast.error('Please specify a band (Nursery/Primary or Secondary).');
      return false;
    }
    const n = parseInt(approveCount, 10);
    if (!n || n <= 0) return false;

    const updated = await markStudentsAsCovered(schoolId, band, n);
    if (updated > 0) {
      await updateSubscriptionAmount(schoolId);
    }
    return updated > 0;
  } catch (err) {
    console.error('Approve extra students error:', err);
    toast.error('Failed to approve extra students. Please try again.');
    return false;
  }
}

// FIX: fetch ALL school students, filter in memory. Handles legacy students missing
//      `status` / `subscriptionCovered` / `createdAt` fields — the previous composite
//      `where` query silently excluded them.
async function markStudentsAsCovered(schoolId, band, count) {
  try {
    const snap = await getDocs(
      query(collection(db, 'students'), where('schoolId', '==', schoolId))
    );

    // Collect eligible: active + uncovered + matching band
    const eligible = [];
    snap.forEach(docSnap => {
      const data = docSnap.data();
      const isActive    = (data.status || 'active') === 'active';
      const isUncovered = data.subscriptionCovered !== true;
      if (!isActive || !isUncovered) return;
      if (getBandFromLevel(data.level) !== band) return;
      eligible.push({ ref: docSnap.ref, data });
    });

    // Sort oldest-first (fallback: 0 for missing createdAt)
    eligible.sort((a, b) => {
      const aVal = a.data.createdAt;
      const bVal = b.data.createdAt;
      const aTime = aVal?.toDate ? aVal.toDate().getTime() : (aVal ? new Date(aVal).getTime() : 0);
      const bTime = bVal?.toDate ? bVal.toDate().getTime() : (bVal ? new Date(bVal).getTime() : 0);
      return aTime - bTime;
    });

    const toUpdate = eligible.slice(0, count);
    if (toUpdate.length === 0) return 0;

    const batch = writeBatch(db);
    toUpdate.forEach(item => batch.update(item.ref, { subscriptionCovered: true }));
    await batch.commit();
    return toUpdate.length;
  } catch (err) {
    console.error('Mark students as covered error:', err);
    toast.warning('Unable to mark students as covered. Please contact support.');
    return 0;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// AUTO-LOCK EXPIRED SUBSCRIPTIONS
// ───────────────────────────────────────────────────────────────────────────────
export async function autoLockExpiredSubscriptions() {
  const now = new Date();
  const { getCurrentTerm, getCurrentSession } = await import('./academic-calendar.js');
  let currentTerm, currentSession;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      currentTerm = getCurrentTerm();
      currentSession = getCurrentSession();
      break;
    } catch (e) {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  if (!currentTerm || !currentSession) return;

  try {
    const schoolsSnapshot = await getDocs(collection(db, 'schools'));
    const batch = writeBatch(db);
    let updateCount = 0;

    for (const schoolDoc of schoolsSnapshot.docs) {
      const schoolId = schoolDoc.id;
      const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
      const subSnap = await getDoc(subRef);
      if (!subSnap.exists()) continue;

      const data = subSnap.data();
      if (data.status !== 'active' || data.locked === true) continue;

      let shouldExpire = false;
      if (data.endDate) {
        const endDate = data.endDate.toDate ? data.endDate.toDate() : new Date(data.endDate);
        if (endDate < now) shouldExpire = true;
      }
      if (data.term !== currentTerm || data.session !== currentSession) {
        shouldExpire = true;
      }

      if (shouldExpire) {
        batch.update(subRef, {
          status: 'expired',
          locked: true,
          plan: PLAN_FOR_EXPIRED,
          lastUpdated: now,
          autoExpired: true
        });
        updateCount++;
      }
    }

    if (updateCount > 0) {
      await batch.commit();
      console.log(`autoLockExpiredSubscriptions: expired ${updateCount} school(s).`);
    }
  } catch (err) {
    console.error('Auto-lock expired subscriptions error:', err);
    toast.warning('Failed to check for expired subscriptions. Please try again later.');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// RENEWAL — marks all active students as covered
// FIX: fetches ALL school students, filters in memory — includes legacy students
//      missing `status` field (previously excluded, leaving them permanently pending).
// ───────────────────────────────────────────────────────────────────────────────
export async function renewSubscriptionForCurrentTerm(schoolId, coveredStudents = null, costPerStudent = null) {
  try {
    const { getCurrentTerm, getCurrentSession, initAcademicCalendar } = await import('./academic-calendar.js');
    await initAcademicCalendar();
    let currentTerm, currentSession;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        currentTerm = getCurrentTerm();
        currentSession = getCurrentSession();
        break;
      } catch (e) {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    if (!currentTerm || !currentSession) throw new Error('Calendar not ready');

    const termEnd = getTermEndDateFromSessionAndTerm(currentSession, currentTerm);
    if (!termEnd) throw new Error('Unable to determine term end date');

    // ── STEP 1: Mark all ACTIVE students as covered ──
    // FIX: fetch all school students, filter in memory so legacy students
    //      (missing `status` field → treated as active) are included.
    const studentsSnap = await getDocs(
      query(collection(db, 'students'), where('schoolId', '==', schoolId))
    );
    const toMarkRefs = [];
    studentsSnap.forEach(docSnap => {
      const data = docSnap.data();
      const isActive = (data.status || 'active') === 'active';
      if (isActive && data.subscriptionCovered !== true) {
        toMarkRefs.push(docSnap.ref);
      }
    });
    const CHUNK_SIZE = 450;
    for (let i = 0; i < toMarkRefs.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      toMarkRefs.slice(i, i + CHUNK_SIZE).forEach(ref =>
        batch.update(ref, { subscriptionCovered: true }));
      await batch.commit();
    }

    // ── STEP 2: Compute summary (all active students now covered) ──
    const subRef = doc(db, 'schools', schoolId, 'subscription', SUBSCRIPTION_DOC_ID);
    const subSnap = await getDoc(subRef);
    const existingSub = subSnap.exists() ? subSnap.data() : null;
    const existingBandStatus = existingSub?.bandStatus || null;

    const summary = await getBandSummary(schoolId, existingSub);
    const now = new Date();

    const data = {
      status: 'active',
      locked: false,
      plan: PLAN_FOR_ACTIVE,
      term: currentTerm,
      session: currentSession,
      startDate: now,
      endDate: termEnd,
      coveredNurseryPrimary: summary.nurseryPrimary.covered,
      coveredSecondary:      summary.secondary.covered,
      totalAmount:           summary.totalDue,
      pricingMode:           'dual',
      bandStatus: existingBandStatus || {
        nurseryPrimary: { active: true },
        secondary:      { active: true }
      },
      lastUpdated: now,
      autoExpired: false
    };

    if (subSnap.exists()) {
      await updateDoc(subRef, data);
    } else {
      await setDoc(subRef, data);
    }
    return true;
  } catch (err) {
    console.error('Renew subscription error:', err);
    toast.error('Failed to renew subscription. Please try again or contact support.');
    return false;
  }
}

function getTermEndDateFromSessionAndTerm(session, term) {
  if (!session || !term) return null;
  const startYear = parseInt(session.split('/')[0]);
  if (isNaN(startYear)) return null;
  let monthEnd, dayEnd;
  switch (term) {
    case 'First Term':  monthEnd = 11; dayEnd = 31; break;
    case 'Second Term': monthEnd = 3;  dayEnd = 30; break;
    case 'Third Term':  monthEnd = 7;  dayEnd = 30; break;
    default: return null;
  }
  return new Date(Date.UTC(startYear, monthEnd, dayEnd, 23, 59, 59));
}

// ───────────────────────────────────────────────────────────────────────────────
// RAW / LISTENER HELPERS
// ───────────────────────────────────────────────────────────────────────────────
export async function getRawSubscription(schoolId) {
  try {
    return await service.getRawSubscription(schoolId);
  } catch (err) {
    console.error('Get raw subscription error:', err);
    toast.error('Unable to fetch subscription details. Please refresh the page.');
    return null;
  }
}

export function onSubscriptionChange(schoolId, callback) {
  const unsubscribe = service.subscribeToSubscription(schoolId, (subData) => {
    let isActive = false;
    if (subData) {
      isActive = (subData.status === 'active' && subData.locked !== true);
    }
    callback({ isActive, data: subData });
  });
  return unsubscribe;
}

export async function syncAcademicSession(schoolId) {
  console.warn('syncAcademicSession is deprecated; academic calendar is now centralised.');
}