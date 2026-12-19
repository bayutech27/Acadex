// super-admin.js - Super admin dashboard
// DUAL PRICING + PER-BAND control:
//   • Per-band columns showing active student counts + ON/OFF toggle.
//   • "Pricing" button per school → override costNurseryPrimary / costSecondary.
//   • Approve Extra modal is band-scoped.
// UPDATED: School activation (handleToggle) now marks ALL active students as
//          subscriptionCovered:true so a freshly-activated school has zero pending.
//          Students added AFTER activation start as subscriptionCovered:false
//          (the legitimate extra-student flow) and stay pending until approved.
// PRESERVED: school-level Activate/Suspend, search/filter, calendar sync, details modal,
//            admin email, phone, plan, expiry column, existing styles.

import { db, auth } from './firebase-config.js';
import {
  collection, getDocs, doc, getDoc, updateDoc, query, where, writeBatch
} from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-firestore.js';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/12.11.0/firebase-auth.js';
import { showNotification, handleError, toast } from './error-handler.js';
import {
  initAcademicCalendar, getCurrentTerm, getCurrentSession, getTermDates,
  subscribeToCalendar
} from './academic-calendar.js';
import {
  approveExtraStudents,
  updateSubscriptionAmount,
  getBandFromLevel,
  BAND_NURSERY_PRIMARY,
  BAND_SECONDARY,
  COST_NURSERY_PRIMARY,
  COST_SECONDARY
} from './plan.js';

let currentUser = null;
let schoolsData = [];
let calendarUnsubscribe = null;
let isLoading = false;
let loadTimeout = null;

const PLAN_FOR_ACTIVE  = 'premium';
const PLAN_FOR_EXPIRED = 'freemium';

// ───────────────────────────────────────────────────────────────────────────────
// STYLES
// ───────────────────────────────────────────────────────────────────────────────
function injectBandStyles() {
  if (document.getElementById('band-toggle-styles')) return;
  const style = document.createElement('style');
  style.id = 'band-toggle-styles';
  style.textContent = `
    .band-cell {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 110px;
    }
    .band-info {
      display: flex;
      flex-direction: column;
      line-height: 1.15;
      min-width: 52px;
    }
    .band-count { font-weight: 600; font-size: .88rem; color: #0f172a; }
    .band-pending { font-size: .72rem; color: #dc2626; }
    .band-toggle {
      min-width: 48px;
      height: 26px;
      padding: 0 10px;
      border-radius: 999px;
      border: none;
      font-size: .78rem;
      font-weight: 700;
      cursor: pointer;
      transition: transform .15s ease, background .2s ease;
      white-space: nowrap;
    }
    .band-toggle.active   { background: #dcfce7; color: #166534; }
    .band-toggle.inactive { background: #fee2e2; color: #991b1b; }
    .band-toggle:disabled { opacity: .5; cursor: not-allowed; }
    .band-toggle:hover:not(:disabled) { transform: scale(1.06); }
    .btn-pricing {
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid #0ea5e9;
      background: #fff;
      color: #0ea5e9;
      font-weight: 600;
      cursor: pointer;
      font-size: .82rem;
      margin-right: 6px;
    }
    .btn-pricing:hover { background: #f0f9ff; }
    @media (max-width: 768px) {
      .band-cell { min-width: 86px; gap: 4px; flex-direction: column; align-items: flex-start; }
      .band-toggle { height: 24px; font-size: .72rem; padding: 0 8px; }
      .btn-pricing { font-size: .75rem; padding: 5px 8px; }
    }
  `;
  document.head.appendChild(style);
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/[&<>]/g, m => m === '&' ? '&amp;' : m === '<' ? '&lt;' : '&gt;');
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

async function waitForCalendarReady() {
  return new Promise((resolve) => {
    try {
      getCurrentTerm();
      resolve();
    } catch (e) {
      const unsubscribe = subscribeToCalendar(() => {
        unsubscribe();
        resolve();
      });
    }
  });
}

function renameTableHeaders() {
  const tbody = document.getElementById('schoolsTableBody');
  if (!tbody) return;
  const table = tbody.closest('table');
  if (!table) return;
  const headers = Array.from(table.querySelectorAll('thead th'));
  if (!headers.length) return;

  const textMap = {
    'total students':  'Nursery/Primary',
    'active students': 'Secondary',
    'locked count':    'Pending'
  };
  let renamed = 0;
  headers.forEach(h => {
    const key = h.textContent.trim().toLowerCase();
    if (textMap[key]) {
      h.textContent = textMap[key];
      renamed++;
    }
  });

  if (renamed === 0 && headers.length >= 10) {
    headers[5].textContent = 'Nursery/Primary';
    headers[6].textContent = 'Secondary';
    headers[7].textContent = 'Pending';
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// AUTH GUARD
// ───────────────────────────────────────────────────────────────────────────────
onAuthStateChanged(auth, async (user) => {
  if (!user) { window.location.href = '/'; return; }
  try {
    const userDoc = await getDoc(doc(db, 'users', user.uid));
    const userData = userDoc.data();
    if (!userData || userData.role !== 'super-admin') { window.location.href = '/'; return; }
    currentUser = { uid: user.uid, ...userData };
    await initAcademicCalendar();
    await waitForCalendarReady();
    if (calendarUnsubscribe) calendarUnsubscribe();
    calendarUnsubscribe = subscribeToCalendar(async (state) => {
      updateCalendarBadge(state);
      await loadDashboard({ silent: true });
    });
    injectBandStyles();
    renameTableHeaders();
    await loadDashboard();
  } catch (err) {
    console.error('Auth guard error:', err);
    toast.error('Unable to verify super admin access. Please log in again.');
    window.location.href = '/';
  }
});

function updateCalendarBadge(state) {
  const termEl = document.getElementById('currentTermDisplay');
  const sessionEl = document.getElementById('currentSessionDisplay');
  if (termEl) termEl.textContent = state.currentTerm;
  if (sessionEl) sessionEl.textContent = state.currentSession;
}

// ───────────────────────────────────────────────────────────────────────────────
// DASHBOARD LOAD
// ───────────────────────────────────────────────────────────────────────────────
async function loadDashboard(options = { silent: false }) {
  if (isLoading) return;
  isLoading = true;
  try {
    await Promise.all([loadStats(), loadSchools()]);
  } catch (err) {
    if (!options.silent) {
      console.error('Dashboard load error:', err);
      toast.error('Unable to load dashboard data. Please refresh the page.');
    } else {
      console.error(err);
    }
  } finally {
    isLoading = false;
  }
}

function debouncedLoadSchools() {
  if (loadTimeout) clearTimeout(loadTimeout);
  loadTimeout = setTimeout(() => loadSchools().catch(err => {
    console.error(err);
    toast.error('Unable to load schools. Please refresh.');
  }), 300);
}

async function loadStats() {
  try {
    const schoolsSnap = await getDocs(collection(db, 'schools'));
    const total = schoolsSnap.size;
    let activeSubs = 0, expiredSubs = 0, totalStudents = 0;
    const promises = [];
    schoolsSnap.forEach(schoolDoc => {
      promises.push((async () => {
        try {
          const subRef = doc(db, 'schools', schoolDoc.id, 'subscription', 'current');
          const subSnap = await getDoc(subRef);
          if (subSnap.exists()) {
            const sub = subSnap.data();
            if (sub.status === 'active') activeSubs++;
            else if (sub.status === 'expired') expiredSubs++;
          }
          const studentsSnap = await getDocs(query(collection(db, 'students'), where('schoolId', '==', schoolDoc.id)));
          totalStudents += studentsSnap.size;
        } catch (err) {
          console.warn('Stats sub-error:', err);
        }
      })());
    });
    await Promise.all(promises);
    document.getElementById('totalSchools').innerText = total;
    document.getElementById('activeSubscriptions').innerText = activeSubs;
    document.getElementById('expiredSubscriptions').innerText = expiredSubs;
    document.getElementById('totalStudentsSuper').innerText = totalStudents;
  } catch (err) {
    console.error('Load stats error:', err);
    toast.error('Unable to load statistics. Please refresh.');
  }
}

async function loadSchools() {
  const search = document.getElementById('searchSchool')?.value.toLowerCase() || '';
  const statusFilter = document.getElementById('filterStatus')?.value || '';
  try {
    const schoolsSnap = await getDocs(collection(db, 'schools'));
    schoolsData = [];
    for (const schoolDoc of schoolsSnap.docs) {
      const school = { id: schoolDoc.id, ...schoolDoc.data() };

      // Admin email
      const adminQuery = query(collection(db, 'users'), where('schoolId', '==', school.id), where('role', '==', 'admin'));
      const adminSnap = await getDocs(adminQuery);
      school.adminEmail = adminSnap.empty ? '—' : adminSnap.docs[0].data().email;

      // Subscription
      const subRef = doc(db, 'schools', school.id, 'subscription', 'current');
      const subSnap = await getDoc(subRef);
      school.subscription = subSnap.exists() ? subSnap.data() : null;

      // Students — one query, bucketed by band in memory
      const studentsSnap = await getDocs(query(collection(db, 'students'), where('schoolId', '==', school.id)));
      school.totalStudents = studentsSnap.size;

      let activeCount = 0, lockedCount = 0;
      let npTotal = 0, npActive = 0, npCovered = 0, npPending = 0;
      let secTotal = 0, secActive = 0, secCovered = 0, secPending = 0;

      studentsSnap.forEach(docSnap => {
        const data = docSnap.data();
        const band = getBandFromLevel(data.level);
        const isActive  = (data.status || 'active') === 'active';
        const isLocked  = data.locked === true;
        const isCovered = data.subscriptionCovered === true;

        if (isLocked) lockedCount++;
        if (band === BAND_NURSERY_PRIMARY) {
          npTotal++;
          if (isActive) { npActive++; if (isCovered) npCovered++; else npPending++; }
        } else {
          secTotal++;
          if (isActive) { secActive++; if (isCovered) secCovered++; else secPending++; }
        }
        if (isActive) activeCount++;
      });

      school.activeStudents         = activeCount;
      school.lockedCount            = lockedCount;
      school.nurseryPrimaryTotal    = npTotal;
      school.nurseryPrimaryActive   = npActive;
      school.nurseryPrimaryCovered  = npCovered;
      school.nurseryPrimaryPending  = npPending;
      school.secondaryTotal         = secTotal;
      school.secondaryActive        = secActive;
      school.secondaryCovered       = secCovered;
      school.secondaryPending       = secPending;

      school.phone = school.phone || '';

      schoolsData.push(school);
    }

    let filtered = schoolsData.filter(s => {
      const matchesSearch = (s.name?.toLowerCase().includes(search) || s.adminEmail?.toLowerCase().includes(search));
      const matchesStatus = !statusFilter || (s.subscription?.status === statusFilter);
      return matchesSearch && matchesStatus;
    });
    renderTable(filtered);
  } catch (err) {
    console.error('Load schools error:', err);
    toast.error('Unable to load schools data. Please refresh.');
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// TABLE RENDER
// ───────────────────────────────────────────────────────────────────────────────
function renderTable(schools) {
  const tbody = document.getElementById('schoolsTableBody');
  if (!tbody) return;
  if (!schools.length) {
    tbody.innerHTML = '<tr><td colspan="10">No schools found</td></tr>';
    return;
  }
  tbody.innerHTML = schools.map(s => {
    const sub = s.subscription || {};
    const status = sub.status || 'expired';
    const statusClass = status === 'active' ? 'active' : (status === 'expired' ? 'expired' : 'suspended');
    const buttonText = status === 'active' ? 'Suspend' : 'Activate';

    const bandStatus = sub.bandStatus || {};
    const npBandOn  = bandStatus.nurseryPrimary?.active !== false;
    const secBandOn = bandStatus.secondary?.active      !== false;

    let expiryDisplay = '—';
    if (sub.endDate) {
      expiryDisplay = new Date(sub.endDate.toDate ? sub.endDate.toDate() : sub.endDate).toLocaleDateString();
    } else if (sub.term && sub.session) {
      const endDate = getTermEndDateFromSessionAndTerm(sub.session, sub.term);
      if (endDate) expiryDisplay = endDate.toLocaleDateString();
    }

    const totalPending = (s.nurseryPrimaryPending || 0) + (s.secondaryPending || 0);
    const hasPending = totalPending > 0;
    const phoneDisplay = s.phone ? escapeHtml(s.phone) : '—';
    const statusEnabled = status === 'active';

    return `
      <tr data-school-id="${s.id}">
        <td><button class="school-link" data-id="${s.id}">${escapeHtml(s.name || '—')}</button></td>
        <td>${escapeHtml(s.adminEmail)}</td>
        <td>${phoneDisplay}</td>
        <td><span class="status-badge status-${statusClass}">${status}</span></td>
        <td>${sub.plan || PLAN_FOR_EXPIRED}</td>
        <td>
          <div class="band-cell">
            <div class="band-info" title="${s.nurseryPrimaryTotal || 0} total, ${s.nurseryPrimaryActive || 0} active, ${s.nurseryPrimaryCovered || 0} covered">
              <span class="band-count">${s.nurseryPrimaryActive || 0}</span>
              ${s.nurseryPrimaryPending > 0 ? `<span class="band-pending">${s.nurseryPrimaryPending} pending</span>` : ''}
            </div>
            <button class="band-toggle ${npBandOn ? 'active' : 'inactive'}"
                    data-school-id="${s.id}"
                    data-band="${BAND_NURSERY_PRIMARY}"
                    data-active="${npBandOn}"
                    ${!statusEnabled ? 'disabled' : ''}
                    title="${!statusEnabled ? 'Activate school first' : (npBandOn ? 'Click to suspend Nursery/Primary' : 'Click to activate Nursery/Primary')}">
              ${npBandOn ? 'ON' : 'OFF'}
            </button>
          </div>
        </td>
        <td>
          <div class="band-cell">
            <div class="band-info" title="${s.secondaryTotal || 0} total, ${s.secondaryActive || 0} active, ${s.secondaryCovered || 0} covered">
              <span class="band-count">${s.secondaryActive || 0}</span>
              ${s.secondaryPending > 0 ? `<span class="band-pending">${s.secondaryPending} pending</span>` : ''}
            </div>
            <button class="band-toggle ${secBandOn ? 'active' : 'inactive'}"
                    data-school-id="${s.id}"
                    data-band="${BAND_SECONDARY}"
                    data-active="${secBandOn}"
                    ${!statusEnabled ? 'disabled' : ''}
                    title="${!statusEnabled ? 'Activate school first' : (secBandOn ? 'Click to suspend Secondary' : 'Click to activate Secondary')}">
              ${secBandOn ? 'ON' : 'OFF'}
            </button>
          </div>
        </td>
        <td title="Nursery/Primary: ${s.nurseryPrimaryPending || 0}, Secondary: ${s.secondaryPending || 0}">
          ${totalPending}
        </td>
        <td>${expiryDisplay}</td>
        <td>
          <button class="btn-pricing pricing-edit" data-id="${s.id}">Pricing</button>
          <button class="btn-warning approve-extra" data-id="${s.id}" ${!hasPending ? 'disabled' : ''}>Approve Extra</button>
          <button class="btn-danger toggle-subscription" data-id="${s.id}" data-status="${status}">${buttonText}</button>
        </td>
      </tr>
    `;
  }).join('');

  document.querySelectorAll('.pricing-edit').forEach(btn =>
    btn.addEventListener('click', () => openPricingModal(btn.dataset.id)));
  document.querySelectorAll('.approve-extra').forEach(btn =>
    btn.addEventListener('click', () => openApproveModal(btn.dataset.id)));
  document.querySelectorAll('.toggle-subscription').forEach(btn => {
    btn.removeEventListener('click', handleToggle);
    btn.addEventListener('click', handleToggle);
  });
  document.querySelectorAll('.band-toggle').forEach(btn => {
    btn.removeEventListener('click', handleBandToggle);
    btn.addEventListener('click', handleBandToggle);
  });
  document.querySelectorAll('.school-link').forEach(btn =>
    btn.addEventListener('click', () => openSchoolDetailsModal(btn.dataset.id)));
}

// ───────────────────────────────────────────────────────────────────────────────
// BAND TOGGLE
// ───────────────────────────────────────────────────────────────────────────────
async function handleBandToggle(e) {
  const btn = e.currentTarget;
  const schoolId = btn.dataset.schoolId;
  const band = btn.dataset.band;
  const currentActive = btn.dataset.active === 'true';
  const bandLabel = band === BAND_NURSERY_PRIMARY ? 'Nursery/Primary' : 'Secondary';

  btn.disabled = true;
  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', 'current');
    const subSnap = await getDoc(subRef);
    if (!subSnap.exists()) {
      toast.error('Subscription record not found.');
      btn.disabled = false;
      return;
    }

    const newActive = !currentActive;
    await updateDoc(subRef, {
      [`bandStatus.${band}.active`]: newActive,
      lastUpdated: new Date()
    });

    toast.success(`${bandLabel} band ${newActive ? 'activated' : 'suspended'}.`);
    await loadDashboard();
  } catch (err) {
    console.error('Band toggle error:', err);
    toast.error('Failed to update band status. Please try again.');
    btn.disabled = false;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// PRICING MODAL
// ───────────────────────────────────────────────────────────────────────────────
function ensurePricingModal() {
  let modal = document.getElementById('pricingModal');
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = 'pricingModal';
  modal.style.cssText = `
    position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;
    align-items:center;justify-content:center;z-index:9999;
  `;
  modal.innerHTML = `
    <div style="background:#fff;border-radius:12px;padding:24px;max-width:440px;width:92%;box-shadow:0 8px 32px rgba(0,0,0,.18);">
      <h3 id="pricingModalTitle" style="margin:0 0 16px;font-size:1.1rem;color:#1e293b;">Edit Pricing</h3>
      <div style="margin-bottom:12px;">
        <label for="priceNurseryPrimary" style="display:block;margin-bottom:6px;font-weight:600;font-size:.9rem;">
          Nursery/Primary (₦ per student per term)
        </label>
        <input type="number" id="priceNurseryPrimary" min="0" step="50"
          style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:.95rem;">
      </div>
      <div style="margin-bottom:16px;">
        <label for="priceSecondary" style="display:block;margin-bottom:6px;font-weight:600;font-size:.9rem;">
          Secondary (₦ per student per term)
        </label>
        <input type="number" id="priceSecondary" min="0" step="50"
          style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:.95rem;">
      </div>
      <p style="margin:0 0 16px;color:#64748b;font-size:.82rem;">
        Changing prices only affects billing calculations. No student records are modified.
      </p>
      <div style="display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;">
        <button id="resetPricingBtn" style="padding:8px 14px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;color:#374151;font-weight:600;cursor:pointer;font-size:.85rem;">
          Reset to Defaults
        </button>
        <button id="cancelPricingBtn" style="padding:8px 14px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;color:#374151;font-weight:600;cursor:pointer;font-size:.85rem;">
          Cancel
        </button>
        <button id="savePricingBtn" style="padding:8px 14px;border:none;border-radius:8px;background:#0ea5e9;color:#fff;font-weight:600;cursor:pointer;font-size:.85rem;">
          Save
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  return modal;
}

function openPricingModal(schoolId) {
  const school = schoolsData.find(s => s.id === schoolId);
  if (!school) return;

  const sub = school.subscription || {};
  const npPrice  = (typeof sub.costNurseryPrimary === 'number' && sub.costNurseryPrimary > 0)
    ? sub.costNurseryPrimary : COST_NURSERY_PRIMARY;
  const secPrice = (typeof sub.costSecondary === 'number' && sub.costSecondary > 0)
    ? sub.costSecondary : COST_SECONDARY;

  const modal = ensurePricingModal();
  document.getElementById('pricingModalTitle').textContent = `Edit Pricing — ${school.name || ''}`;
  document.getElementById('priceNurseryPrimary').value = npPrice;
  document.getElementById('priceSecondary').value = secPrice;
  modal.style.display = 'flex';

  document.getElementById('cancelPricingBtn').onclick = () => { modal.style.display = 'none'; };
  modal.onclick = (e) => { if (e.target === modal) modal.style.display = 'none'; };

  document.getElementById('resetPricingBtn').onclick = () => {
    document.getElementById('priceNurseryPrimary').value = COST_NURSERY_PRIMARY;
    document.getElementById('priceSecondary').value = COST_SECONDARY;
  };

  document.getElementById('savePricingBtn').onclick = async () => {
    const npVal  = parseFloat(document.getElementById('priceNurseryPrimary').value);
    const secVal = parseFloat(document.getElementById('priceSecondary').value);

    if (isNaN(npVal) || npVal < 0 || isNaN(secVal) || secVal < 0) {
      toast.error('Please enter valid prices (numbers ≥ 0).');
      return;
    }

    try {
      const subRef = doc(db, 'schools', schoolId, 'subscription', 'current');
      const subSnap = await getDoc(subRef);
      if (!subSnap.exists()) {
        toast.error('Subscription record not found. Cannot save pricing.');
        return;
      }
      await updateDoc(subRef, {
        costNurseryPrimary: npVal,
        costSecondary:      secVal,
        lastUpdated:        new Date()
      });
      await updateSubscriptionAmount(schoolId);
      toast.success('Pricing updated.');
      modal.style.display = 'none';
      await loadDashboard();
    } catch (err) {
      console.error('Save pricing error:', err);
      toast.error('Failed to update pricing. Please try again.');
    }
  };
}

// ───────────────────────────────────────────────────────────────────────────────
// SCHOOL DETAILS MODAL
// ───────────────────────────────────────────────────────────────────────────────
async function openSchoolDetailsModal(schoolId) {
  const school = schoolsData.find(s => s.id === schoolId);
  if (!school) return;

  const modal = document.getElementById('schoolDetailsModal');
  if (!modal) return;
  modal.style.display = 'flex';

  const body = document.getElementById('schoolDetailsBody');
  body.innerHTML = '<p>Loading school details...</p>';

  let teacherCount = 0, parentCount = 0, subjectCount = 0;
  try {
    const [teachersSnap, parentsSnap, subjectsSnap] = await Promise.all([
      getDocs(query(collection(db, 'teachers'), where('schoolId', '==', schoolId))),
      getDocs(query(collection(db, 'parents'), where('schoolId', '==', schoolId))),
      getDocs(query(collection(db, 'subjects'), where('schoolId', '==', schoolId)))
    ]);
    teacherCount = teachersSnap.size;
    parentCount = parentsSnap.size;
    subjectCount = subjectsSnap.size;
  } catch (err) {
    console.error('Failed to load school details:', err);
  }

  const sub = school.subscription || {};
  const status = sub.status || 'expired';
  const expiryDisplay = sub.endDate
    ? new Date(sub.endDate.toDate ? sub.endDate.toDate() : sub.endDate).toLocaleDateString()
    : '—';

  const bandStatus = sub.bandStatus || {};
  const npBandOn  = bandStatus.nurseryPrimary?.active !== false;
  const secBandOn = bandStatus.secondary?.active      !== false;

  const npPrice  = (typeof sub.costNurseryPrimary === 'number' && sub.costNurseryPrimary > 0)
    ? sub.costNurseryPrimary : COST_NURSERY_PRIMARY;
  const secPrice = (typeof sub.costSecondary === 'number' && sub.costSecondary > 0)
    ? sub.costSecondary : COST_SECONDARY;

  const npBilling    = (school.nurseryPrimaryCovered || 0) * npPrice;
  const secBilling   = (school.secondaryCovered || 0) * secPrice;
  const totalBilling = npBilling + secBilling;

  body.innerHTML = `
    <div class="detail-row"><span class="detail-label">School Name:</span><span class="detail-value">${escapeHtml(school.name || '—')}</span></div>
    <div class="detail-row"><span class="detail-label">Admin Email:</span><span class="detail-value">${escapeHtml(school.adminEmail)}</span></div>
    <div class="detail-row"><span class="detail-label">Phone:</span><span class="detail-value">${escapeHtml(school.phone || '—')}</span></div>
    <div class="detail-row"><span class="detail-label">Status:</span><span class="detail-value">${escapeHtml(status)}</span></div>
    <div class="detail-row"><span class="detail-label">Plan:</span><span class="detail-value">${escapeHtml(sub.plan || PLAN_FOR_EXPIRED)}</span></div>
    <div class="detail-row"><span class="detail-label">Nursery/Primary:</span><span class="detail-value">${school.nurseryPrimaryActive || 0} active (${school.nurseryPrimaryCovered || 0} covered, ${school.nurseryPrimaryPending || 0} pending) — Band ${npBandOn ? 'ON' : 'OFF'}</span></div>
    <div class="detail-row"><span class="detail-label">Secondary:</span><span class="detail-value">${school.secondaryActive || 0} active (${school.secondaryCovered || 0} covered, ${school.secondaryPending || 0} pending) — Band ${secBandOn ? 'ON' : 'OFF'}</span></div>
    <div class="detail-row"><span class="detail-label">Nursery/Primary Billing:</span><span class="detail-value">${school.nurseryPrimaryCovered || 0} × ₦${npPrice.toLocaleString()} = ₦${npBilling.toLocaleString()}</span></div>
    <div class="detail-row"><span class="detail-label">Secondary Billing:</span><span class="detail-value">${school.secondaryCovered || 0} × ₦${secPrice.toLocaleString()} = ₦${secBilling.toLocaleString()}</span></div>
    <div class="detail-row"><span class="detail-label">Total Billed:</span><span class="detail-value"><strong>₦${totalBilling.toLocaleString()}</strong></span></div>
    <div class="detail-row"><span class="detail-label">Teachers:</span><span class="detail-value">${teacherCount}</span></div>
    <div class="detail-row"><span class="detail-label">Parents:</span><span class="detail-value">${parentCount}</span></div>
    <div class="detail-row"><span class="detail-label">Subjects:</span><span class="detail-value">${subjectCount}</span></div>
    <div class="detail-row"><span class="detail-label">Expires:</span><span class="detail-value">${expiryDisplay}</span></div>
  `;

  document.getElementById('schoolDetailsTitle').textContent = school.name || 'School Details';
}

// ───────────────────────────────────────────────────────────────────────────────
// SCHOOL-LEVEL ACTIVATE / SUSPEND
// UPDATED: Activation marks all active students as subscriptionCovered:true and
//          refreshes band counts, so the school has zero pending after activation.
//          Students added later stay pending until super-admin approves them.
// ───────────────────────────────────────────────────────────────────────────────
async function handleToggle(e) {
  const btn = e.currentTarget;
  const schoolId = btn.dataset.id;
  const currentStatus = btn.dataset.status;
  const originalText = btn.innerText;
  btn.disabled = true;

  try {
    const subRef = doc(db, 'schools', schoolId, 'subscription', 'current');
    const subSnap = await getDoc(subRef);
    if (!subSnap.exists()) {
      toast.error('Subscription record not found. Please refresh the page.');
      btn.disabled = false;
      return;
    }

    if (currentStatus === 'active') {
      await updateDoc(subRef, {
        status: 'expired',
        locked: true,
        plan: PLAN_FOR_EXPIRED,
        lastUpdated: new Date(),
        autoExpired: false
      });
      toast.success('School suspended successfully.');
    } else {
      // ── STEP 1: Mark all ACTIVE students as covered ──
      // (The school just paid for the term — no student in this school is pending.)
      // Chunked batches (500-write limit).
      const studentsSnap = await getDocs(
        query(
          collection(db, 'students'),
          where('schoolId', '==', schoolId),
          where('status', '==', 'active')
        )
      );
      const toMarkRefs = [];
      studentsSnap.forEach(docSnap => {
        if (docSnap.data().subscriptionCovered !== true) {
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

      // ── STEP 2: Update subscription doc ──
      const currentTerm = getCurrentTerm();
      const currentSession = getCurrentSession();
      const termDates = getTermDates();
      const termEndDate = new Date(termDates.end + 'T23:59:59.999Z');

      const existing = subSnap.data();
      const updateData = {
        status: 'active',
        locked: false,
        plan: PLAN_FOR_ACTIVE,
        term: currentTerm,
        session: currentSession,
        endDate: termEndDate,
        lastUpdated: new Date(),
        autoExpired: false
      };
      if (!existing.bandStatus) {
        updateData.bandStatus = {
          nurseryPrimary: { active: true },
          secondary:      { active: true }
        };
      }
      await updateDoc(subRef, updateData);

      // ── STEP 3: Refresh derived band counts + totalAmount ──
      await updateSubscriptionAmount(schoolId);

      toast.success('School activated. Subscription valid until end of current term.');
    }
    await loadDashboard();
  } catch (err) {
    console.error('Toggle error:', err);
    if (err.code === 'permission-denied') {
      toast.error('Permission denied. Please check your super-admin privileges.');
    } else {
      toast.error('Operation failed. Please try again.');
    }
    btn.disabled = false;
    btn.innerText = originalText;
  }
}

// ───────────────────────────────────────────────────────────────────────────────
// APPROVE EXTRA MODAL — band-scoped
// ───────────────────────────────────────────────────────────────────────────────
function ensureBandPicker() {
  let bandPicker = document.getElementById('approveBandSelect');
  if (bandPicker) return bandPicker;

  const modal = document.getElementById('approveExtraModal');
  if (!modal) return null;

  const wrapper = document.createElement('div');
  wrapper.style.cssText = 'margin-bottom:12px;';
  wrapper.innerHTML = `
    <label for="approveBandSelect" style="display:block;margin-bottom:6px;font-weight:600;">Band:</label>
    <select id="approveBandSelect" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:6px;">
      <option value="${BAND_NURSERY_PRIMARY}">Nursery/Primary (₦${COST_NURSERY_PRIMARY})</option>
      <option value="${BAND_SECONDARY}">Secondary (₦${COST_SECONDARY})</option>
    </select>
  `;

  const pendingEl = document.getElementById('pendingCount');
  if (pendingEl && pendingEl.parentElement) {
    pendingEl.parentElement.insertBefore(wrapper, pendingEl.parentElement.firstChild);
  } else {
    const inner = modal.querySelector('div') || modal;
    inner.insertBefore(wrapper, inner.firstChild);
  }

  return document.getElementById('approveBandSelect');
}

async function openApproveModal(schoolId) {
  const school = schoolsData.find(s => s.id === schoolId);
  if (!school) return;

  const modal = document.getElementById('approveExtraModal');
  if (!modal) return;

  const bandPicker = ensureBandPicker();
  if (!bandPicker) return;

  const refreshPending = () => {
    const band = bandPicker.value;
    const pending = band === BAND_NURSERY_PRIMARY
      ? (school.nurseryPrimaryPending || 0)
      : (school.secondaryPending || 0);
    const pendingEl = document.getElementById('pendingCount');
    if (pendingEl) pendingEl.innerText = pending;
    const approveCount = document.getElementById('approveCount');
    if (approveCount) approveCount.value = pending;
  };

  if ((school.secondaryPending || 0) > (school.nurseryPrimaryPending || 0)) {
    bandPicker.value = BAND_SECONDARY;
  } else {
    bandPicker.value = BAND_NURSERY_PRIMARY;
  }

  bandPicker.onchange = refreshPending;
  refreshPending();

  modal.style.display = 'flex';

  const confirmBtn = document.getElementById('confirmApproveBtn');
  if (confirmBtn) {
    confirmBtn.onclick = async () => {
      const band = bandPicker.value;
      const count = parseInt(document.getElementById('approveCount')?.value || '0', 10);
      const pending = band === BAND_NURSERY_PRIMARY
        ? (school.nurseryPrimaryPending || 0)
        : (school.secondaryPending || 0);

      if (count > 0 && count <= pending) {
        try {
          const ok = await approveExtraStudents(schoolId, band, count);
          if (ok) {
            toast.success(`${count} ${band === BAND_NURSERY_PRIMARY ? 'Nursery/Primary' : 'Secondary'} student(s) approved.`);
            modal.style.display = 'none';
            await loadDashboard();
          } else {
            toast.error('Failed to approve students. Please try again.');
          }
        } catch (err) {
          console.error('Approve extra error:', err);
          toast.error('Failed to approve extra students. Please try again.');
        }
      } else {
        toast.error('Invalid count. Please enter a number between 1 and the pending count.');
      }
    };
  }

  const closeBtn = document.getElementById('closeApproveModal');
  if (closeBtn) closeBtn.onclick = () => modal.style.display = 'none';
}

// ───────────────────────────────────────────────────────────────────────────────
// EVENT LISTENERS
// ───────────────────────────────────────────────────────────────────────────────
document.getElementById('closeSchoolDetailsModal')?.addEventListener('click', () => {
  const modal = document.getElementById('schoolDetailsModal');
  if (modal) modal.style.display = 'none';
});

document.getElementById('searchSchool')?.addEventListener('input', debouncedLoadSchools);
document.getElementById('filterStatus')?.addEventListener('change', debouncedLoadSchools);
document.getElementById('refreshBtn')?.addEventListener('click', () => loadDashboard());
document.getElementById('logoutBtn')?.addEventListener('click', async () => {
  if (calendarUnsubscribe) calendarUnsubscribe();
  await auth.signOut();
  window.location.href = '/';
});