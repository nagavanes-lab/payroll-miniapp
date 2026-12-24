/* Telegram Mini App (GitHub Pages + Telegram CloudStorage) */
(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
  }

  const store = new window.PayrollStore();

  const state = {
    tab: "day",
    selectedDate: todayStr(),
    month: currentMonthStr(),
    currency: "₽",
    employees: [],
    allEmployees: [],
    daySheet: null,
    payroll: null,
    advances: [],
    detailItem: null,
    showArchived: false,
    advanceFilterEmployee: "",
    dayModalWorked: true,
  };

  const MONTHS_RU = [
    "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
    "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
  ];
  const MONTHS_GEN_RU = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
  ];
  const WEEKDAYS_RU = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

  // ---------- Helpers ----------

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function currentMonthStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }

  function shiftDate(isoDate, deltaDays) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d + deltaDays);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }

  function shiftMonth(monthStr, delta) {
    const [y, m] = monthStr.split("-").map(Number);
    const dt = new Date(y, m - 1 + delta, 1);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
  }

  function formatDayLabel(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const today = todayStr();
    const yesterday = shiftDate(today, -1);
    const tomorrow = shiftDate(today, 1);

    let prefix = WEEKDAYS_RU[dt.getDay()];
    if (isoDate === today) prefix = "Сегодня";
    else if (isoDate === yesterday) prefix = "Вчера";
    else if (isoDate === tomorrow) prefix = "Завтра";

    return `📅 ${prefix}, ${d} ${MONTHS_GEN_RU[m - 1]} ${y}`;
  }

  function updateLiveClock() {
    const el = document.getElementById("modeBadge");
    if (!el) return;
    const now = new Date();
    const day = now.getDate();
    const month = MONTHS_GEN_RU[now.getMonth()];
    const year = now.getFullYear();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    el.textContent = `${day} ${month} ${year} • ${hh}:${mm}`;
  }

  function formatMonthLabel(monthStr) {
    const [y, m] = monthStr.split("-").map(Number);
    return `${MONTHS_RU[m - 1]} ${y}`;
  }

  function formatDateRu(isoDate) {
    if (!isoDate) return "";
    const parts = isoDate.split("-");
    return parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : isoDate;
  }

  function formatMoney(val) {
    const num = Number(val || 0);
    const sign = num < 0 ? "−" : "";
    const abs = Math.abs(num);
    const formatted = Number.isInteger(abs)
      ? abs.toLocaleString("ru-RU")
      : abs.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${sign}${formatted} ${state.currency}`;
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function haptic(type = "light") {
    try {
      if (tg && tg.HapticFeedback) tg.HapticFeedback.impactOccurred(type);
    } catch (_) {}
  }

  let toastTimer = null;
  function showToast(message) {
    const el = document.getElementById("toast");
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2500);
  }

  // ---------- Data Loading ----------

  function loadEmployees() {
    state.employees = store.listEmployees(false);
    state.allEmployees = store.listEmployees(true);
    populateEmployeeSelects();
    renderEmployees();
  }

  async function loadDaySheet() {
    document.getElementById("dayLabelBtn").textContent = formatDayLabel(state.selectedDate);
    document.getElementById("dayPickerInput").value = state.selectedDate;
    const todayBtn = document.getElementById("todayBtn");
    if (todayBtn) todayBtn.classList.toggle("hidden", state.selectedDate === todayStr());
    state.daySheet = await store.getDaySheet(state.selectedDate);
    renderDaySheet();
  }

  async function loadPayroll() {
    document.getElementById("monthLabel").textContent = formatMonthLabel(state.month);
    state.payroll = await store.getPayrollSummary(state.month);
    renderPayroll();
  }

  async function loadAdvances() {
    state.advances = await store.listAdvances(state.month, state.advanceFilterEmployee || null);
    renderAdvances();
  }

  async function refreshAll() {
    loadEmployees();
    await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
  }

  // ---------- Rendering ----------

  function populateEmployeeSelects() {
    const filterSel = document.getElementById("advanceEmployeeFilter");
    const prev = filterSel.value;
    filterSel.innerHTML = `<option value="">Все сотрудники</option>` +
      state.allEmployees
        .map((e) => `<option value="${e.id}">${escapeHtml(e.name)}${e.is_active ? "" : " (архив)"}</option>`)
        .join("");
    filterSel.value = prev;

    const advSel = document.getElementById("advEmployeeInput");
    advSel.innerHTML = state.employees.length
      ? state.employees
          .map((e) => `<option value="${e.id}">${escapeHtml(e.name)} (${formatMoney(e.daily_rate)}/день)</option>`)
          .join("")
      : `<option value="">Сначала добавьте сотрудника</option>`;
  }

  function renderDaySheet() {
    const sheet = state.daySheet;
    if (!sheet) return;

    const s = sheet.summary;
    document.getElementById("dayWorkedCount").textContent = String(s.worked_count);
    document.getElementById("dayOffCount").textContent = String(s.off_count);
    document.getElementById("dayTotalEarned").textContent = formatMoney(s.day_total);

    const unmarkedEl = document.getElementById("dayUnmarkedBadge");
    if (s.unmarked_count > 0) {
      unmarkedEl.textContent = `Не отмечено: ${s.unmarked_count}`;
      unmarkedEl.className = "badge pill-warning";
    } else if (sheet.items.length > 0) {
      unmarkedEl.textContent = "Все отмечены ✓";
      unmarkedEl.className = "badge pill-success";
    } else {
      unmarkedEl.textContent = "";
      unmarkedEl.className = "badge hidden";
    }

    const list = document.getElementById("daySheetList");
    if (!sheet.items.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>Добавьте сотрудников с их дневной ставкой, чтобы вести ежедневный табель.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyDayAddEmpBtn">+ Добавить сотрудника</button>
        </div>
      `;
      document.getElementById("emptyDayAddEmpBtn").addEventListener("click", () => {
        switchTab("employees");
        openEmployeeModal();
      });
      return;
    }

    list.innerHTML = sheet.items
      .map((item) => {
        let cardCls = "card card-clickable";
        let statusBadge = `<span class="badge pill-muted">Не отмечен</span>`;
        if (item.status === "worked") {
          cardCls += " card-worked";
          statusBadge = `<span class="badge pill-success">+${formatMoney(item.daily_rate)}</span>`;
        } else if (item.status === "off") {
          cardCls += " card-off";
          statusBadge = `<span class="badge pill-danger">Не работал • 0 ${state.currency}</span>`;
        }

        const descBlock = item.description
          ? `<p class="work-desc">${escapeHtml(item.description)}</p>`
          : item.status === "worked"
            ? `<p class="work-desc text-hint">Нажмите, чтобы добавить описание работы</p>`
            : "";

        return `
          <div class="${cardCls}" data-day-emp="${item.employee_id}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(item.name)}</h3>
                <p class="card-sub">${escapeHtml(item.position || "Ставка")}: ${formatMoney(item.default_rate)}/день</p>
              </div>
              ${statusBadge}
            </div>
            ${descBlock}
            <div class="quick-actions">
              <button class="btn btn-sm ${item.status === "worked" ? "btn-success" : "btn-ghost"}" type="button" data-quick-worked="${item.employee_id}">
                ✅ Работал
              </button>
              <button class="btn btn-sm ${item.status === "off" ? "btn-danger-ghost" : "btn-ghost"}" type="button" data-quick-off="${item.employee_id}">
                🚫 Не работал
              </button>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-day-emp]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("[data-quick-worked]") || e.target.closest("[data-quick-off]")) return;
        const item = sheet.items.find((x) => x.employee_id === Number(card.dataset.dayEmp));
        if (item) openDayEntryModal(item);
      });
    });

    list.querySelectorAll("[data-quick-worked]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = sheet.items.find((x) => x.employee_id === Number(btn.dataset.quickWorked));
        if (item) openDayEntryModal(item, true);
      });
    });

    list.querySelectorAll("[data-quick-off]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const empId = Number(btn.dataset.quickOff);
        const item = sheet.items.find((x) => x.employee_id === empId);
        if (!item) return;
        if (item.status === "off") {
          openDayEntryModal(item, false);
          return;
        }
        try {
          await store.upsertDailyEntry({
            employee_id: empId,
            work_date: state.selectedDate,
            worked: false,
            description: "Не работал",
          });
          haptic("medium");
          showToast(`${item.name}: отмечен нерабочий день (0 ${state.currency})`);
          await Promise.all([loadDaySheet(), loadPayroll()]);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  function renderPayroll() {
    const data = state.payroll;
    if (!data) return;

    const t = data.totals;
    document.getElementById("sumBalance").textContent = formatMoney(t.balance_total);
    document.getElementById("sumEarned").textContent = formatMoney(t.earned_total);
    document.getElementById("sumAdvances").textContent = t.advances_total > 0
      ? `−${formatMoney(t.advances_total)}`
      : formatMoney(0);
    document.getElementById("sumWorkedMeta").textContent =
      `Отработано смен: ${t.worked_days} • Закрыто: ${t.paid_count} из ${t.employees_count}`;

    const list = document.getElementById("payrollList");
    if (!data.items.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>Нет сотрудников для расчёта зарплаты.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyPayrollEmpBtn">+ Добавить сотрудника</button>
        </div>
      `;
      document.getElementById("emptyPayrollEmpBtn").addEventListener("click", () => {
        switchTab("employees");
        openEmployeeModal();
      });
      return;
    }

    list.innerHTML = data.items
      .map((item) => {
        const isNeg = item.balance < 0;
        const balanceCls = isNeg ? "text-danger" : (item.balance > 0 ? "text-success" : "");
        const cardCls = isNeg ? "card card-clickable card-negative" : "card card-clickable";

        let statusBadge = `<span class="badge pill-warning">К выплате</span>`;
        if (item.is_paid) {
          statusBadge = `<span class="badge pill-success">Закрыто ✓</span>`;
        } else if (isNeg) {
          statusBadge = `<span class="badge pill-danger">Долг по авансу</span>`;
        } else if (item.balance === 0) {
          statusBadge = `<span class="badge pill-muted">Баланс 0</span>`;
        }

        const allTimeNote = item.all_time_balance !== item.balance
          ? `<span>Общий баланс: <b class="${item.all_time_balance < 0 ? "text-danger" : ""}">${formatMoney(item.all_time_balance)}</b></span>`
          : "";

        return `
          <div class="${cardCls}" data-detail-emp="${item.employee_id}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(item.name)}</h3>
                <p class="card-sub">
                  Раб. дней: <b>${item.worked_days}</b>${item.off_days ? ` • не раб.: ${item.off_days}` : ""} • ставка ${formatMoney(item.daily_rate)}
                </p>
              </div>
              <div class="card-amount ${balanceCls}">${formatMoney(item.balance)}</div>
            </div>
            <div class="card-breakdown">
              <span>Начислено: <b>${formatMoney(item.earned_total)}</b></span>
              <span>Авансы: <b class="${item.advances_total > 0 ? "text-danger" : ""}">${item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0)}</b></span>
              ${allTimeNote}
            </div>
            <div class="card-footer">
              ${statusBadge}
              <div style="display:flex; gap:6px;">
                <button class="btn btn-sm btn-ghost" type="button" data-quick-adv="${item.employee_id}">+ Аванс</button>
                <button
                  class="btn btn-sm ${item.is_paid ? "btn-ghost" : "btn-success"}"
                  type="button"
                  data-toggle-payout="${item.employee_id}"
                  data-next-paid="${item.is_paid ? "0" : "1"}"
                >${item.is_paid ? "Снять" : "Выплачено"}</button>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-detail-emp]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const item = data.items.find((x) => x.employee_id === Number(card.dataset.detailEmp));
        if (item) openDetailModal(item);
      });
    });

    list.querySelectorAll("[data-quick-adv]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openAdvanceModal(null, Number(btn.dataset.quickAdv));
      });
    });

    list.querySelectorAll("[data-toggle-payout]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const empId = Number(btn.dataset.togglePayout);
        const paid = btn.dataset.nextPaid === "1";
        try {
          await store.togglePayout(empId, state.month, paid);
          haptic("medium");
          showToast(paid ? "Месяц отмечен как выплаченный" : "Отметка о выплате снята");
          await loadPayroll();
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  function renderAdvances() {
    const total = state.advances.reduce((acc, a) => acc + Number(a.amount || 0), 0);
    const sumEl = document.getElementById("advancesSumValue");
    if (sumEl) {
      sumEl.textContent = total > 0 ? `−${formatMoney(total)}` : formatMoney(0);
    }
    const cntEl = document.getElementById("advancesCountBadge");
    if (cntEl) {
      cntEl.textContent = `${state.advances.length} шт.`;
    }

    const list = document.getElementById("advancesList");
    if (!state.advances.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>За ${escapeHtml(formatMonthLabel(state.month))} авансы не выдавались.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyAddAdvBtn">+ Записать аванс</button>
        </div>
      `;
      document.getElementById("emptyAddAdvBtn").addEventListener("click", () => openAdvanceModal());
      return;
    }

    list.innerHTML = state.advances
      .map((adv) => `
        <div class="card card-clickable adv-card" data-edit-adv="${adv.id}">
          <div class="card-top">
            <div>
              <h3 class="card-title">${escapeHtml(adv.employee_name)}</h3>
              <div class="adv-meta-row">
                <span>📅 ${formatDateRu(adv.advance_date)}</span>
              </div>
            </div>
            <div class="card-amount text-danger">−${formatMoney(adv.amount)}</div>
          </div>
          ${adv.comment ? `<p class="adv-comment">${escapeHtml(adv.comment)}</p>` : ""}
        </div>
      `)
      .join("");

    list.querySelectorAll("[data-edit-adv]").forEach((card) => {
      card.addEventListener("click", () => {
        const adv = state.advances.find((x) => x.id === Number(card.dataset.editAdv));
        if (adv) openAdvanceModal(adv);
      });
    });
  }

  function renderEmployees() {
    const items = state.allEmployees;
    const list = document.getElementById("employeesList");

    if (!items.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>Список сотрудников пуст. Добавьте первого работника и укажите его дневную ставку.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyEmpBtn">+ Добавить сотрудника</button>
        </div>
      `;
      document.getElementById("emptyEmpBtn").addEventListener("click", () => openEmployeeModal());
      return;
    }

    list.innerHTML = items
      .map((emp) => {
        const archivedPill = !emp.is_active ? `<span class="badge pill-danger">Архив</span>` : "";
        return `
          <div class="card card-clickable" data-edit-emp="${emp.id}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(emp.name)} ${archivedPill}</h3>
                <p class="card-sub">${escapeHtml(emp.position || "Сотрудник")}</p>
              </div>
              <div class="card-amount">${formatMoney(emp.daily_rate)}<div class="card-sub">в день</div></div>
            </div>
            ${emp.note ? `<p class="work-desc text-hint">${escapeHtml(emp.note)}</p>` : ""}
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-edit-emp]").forEach((card) => {
      card.addEventListener("click", () => {
        const emp = state.allEmployees.find((x) => x.id === Number(card.dataset.editEmp));
        if (emp) openEmployeeModal(emp);
      });
    });
  }

  // ---------- Modals ----------

  function showModal(id) {
    document.getElementById(id).classList.remove("hidden");
  }

  function closeModal(id) {
    document.getElementById(id).classList.add("hidden");
  }

  function setDayModalStatus(worked) {
    state.dayModalWorked = worked;
    document.getElementById("statusWorkedBtn").classList.toggle("active-worked", worked);
    document.getElementById("statusOffBtn").classList.toggle("active-off", !worked);

    const rateField = document.getElementById("dayRateField");
    const descLabel = document.getElementById("dayDescLabel");
    const descInput = document.getElementById("dayEntryDesc");

    if (worked) {
      rateField.classList.remove("hidden");
      descLabel.textContent = "Какую работу выполнял";
      descInput.placeholder = "Опишите, что делал сотрудник в этот день...";
    } else {
      rateField.classList.add("hidden");
      descLabel.textContent = "Причина (необязательно)";
      descInput.placeholder = "Например: выходной, отпросился, больничный";
    }
  }

  function openDayEntryModal(item, forceWorked = null) {
    document.getElementById("dayEntryTitle").textContent = item.name;
    document.getElementById("dayEntrySubtitle").textContent = formatDayLabel(state.selectedDate);
    document.getElementById("dayEntryEmpId").value = String(item.employee_id);
    document.getElementById("dayEntryDate").value = state.selectedDate;

    const initialWorked = forceWorked !== null ? forceWorked : (item.status === "off" ? false : true);
    setDayModalStatus(initialWorked);

    const rateVal = item.status === "worked" ? item.daily_rate : item.default_rate;
    document.getElementById("dayEntryRate").value = String(rateVal);
    document.getElementById("dayEntryDesc").value = item.description || "";
    document.getElementById("dayEntryClearBtn").classList.toggle("hidden", item.status === "unmarked");

    showModal("dayEntryModal");
  }

  function openEmployeeModal(emp = null) {
    document.getElementById("employeeModalTitle").textContent = emp
      ? "Редактировать сотрудника"
      : "Новый сотрудник";
    document.getElementById("empIdInput").value = emp ? emp.id : "";
    document.getElementById("empNameInput").value = emp ? emp.name : "";
    document.getElementById("empPositionInput").value = emp ? emp.position : "";
    document.getElementById("empRateInput").value = emp ? emp.daily_rate : "";
    document.getElementById("empNoteInput").value = emp ? emp.note : "";

    const delBtn = document.getElementById("empDeleteBtn");
    delBtn.classList.toggle("hidden", !emp);
    showModal("employeeModal");
  }

  function openAdvanceModal(adv = null, preselectedEmpId = null) {
    if (!state.employees.length && !adv) {
      showToast("Сначала добавьте сотрудника");
      switchTab("employees");
      openEmployeeModal();
      return;
    }
    document.getElementById("advanceModalTitle").textContent = adv ? "Редактировать аванс" : "Выдать аванс";
    document.getElementById("advIdInput").value = adv ? adv.id : "";
    document.getElementById("advEmployeeInput").value = adv
      ? String(adv.employee_id)
      : preselectedEmpId
        ? String(preselectedEmpId)
        : String(state.employees[0].id);

    const defaultDate = state.tab === "day"
      ? state.selectedDate
      : (state.month === currentMonthStr() ? todayStr() : `${state.month}-01`);
    document.getElementById("advDateInput").value = adv ? adv.advance_date : defaultDate;
    document.getElementById("advAmountInput").value = adv ? adv.amount : "";
    document.getElementById("advCommentInput").value = adv ? adv.comment : "";
    document.getElementById("advDeleteBtn").classList.toggle("hidden", !adv);
    showModal("advanceModal");
  }

  function openDetailModal(item) {
    state.detailItem = item;
    document.getElementById("detailTitle").textContent = item.name;
    document.getElementById("detailSubtitle").textContent =
      `${formatMonthLabel(state.month)} • ставка ${formatMoney(item.daily_rate)}/день`;

    const balCls = item.balance < 0 ? "text-danger" : (item.balance > 0 ? "text-success" : "");

    const daysHtml = item.entries.length
      ? item.entries
          .map((e) => `
            <div class="card ${e.worked ? "card-worked" : "card-off"}">
              <div class="card-top">
                <span class="card-sub"><b>${formatDateRu(e.work_date)}</b></span>
                ${e.worked
                  ? `<span class="badge pill-success">+${formatMoney(e.daily_rate)}</span>`
                  : `<span class="badge pill-danger">Не работал • 0 ${state.currency}</span>`
                }
              </div>
              ${e.description ? `<p class="work-desc">${escapeHtml(e.description)}</p>` : ""}
            </div>
          `)
          .join("")
      : `<div class="empty-state"><p>За этот месяц нет отмеченных дней.</p></div>`;

    const advHtml = item.advances.length
      ? item.advances
          .map((a) => `
            <div class="card">
              <div class="card-top">
                <span class="card-sub"><b>${formatDateRu(a.advance_date)}</b>${a.comment ? ` — ${escapeHtml(a.comment)}` : ""}</span>
                <span class="badge pill-danger">−${formatMoney(a.amount)}</span>
              </div>
            </div>
          `)
          .join("")
      : `<div class="empty-state"><p>Авансов в этом месяце не было.</p></div>`;

    const allTimeBanner = item.all_time_balance !== item.balance
      ? `<div class="card"><div class="card-top"><span class="card-sub">Накопленный баланс за всё время</span><b class="${item.all_time_balance < 0 ? "text-danger" : "text-success"}">${formatMoney(item.all_time_balance)}</b></div></div>`
      : "";

    document.getElementById("detailBody").innerHTML = `
      <div class="detail-summary">
        <div class="detail-stat">
          <div class="detail-stat-label">Начислено (${item.worked_days} дн.)</div>
          <div class="detail-stat-val">${formatMoney(item.earned_total)}</div>
        </div>
        <div class="detail-stat">
          <div class="detail-stat-label">Авансы</div>
          <div class="detail-stat-val text-danger">${item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0)}</div>
        </div>
        <div class="detail-stat">
          <div class="detail-stat-label">Баланс</div>
          <div class="detail-stat-val ${balCls}">${formatMoney(item.balance)}</div>
        </div>
      </div>
      ${allTimeBanner}
      <div class="section-header" style="margin-top:4px;">
        <span class="section-title">Дни и выполненные работы (${item.entries.length})</span>
      </div>
      ${daysHtml}
      <div class="section-header" style="margin-top:6px;">
        <span class="section-title">Авансы (${item.advances.length})</span>
      </div>
      ${advHtml}
    `;
    showModal("detailModal");
  }

  // ---------- Reports ----------

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      haptic("light");
      showToast("Отчёт скопирован в буфер обмена");
    } catch (_) {
      window.prompt("Скопируйте отчёт:", text);
    }
  }

  function buildEmployeeReport(item) {
    const lines = [
      `Расчёт зарплаты: ${item.name}`,
      `Период: ${formatMonthLabel(state.month)}`,
      `Отработано дней: ${item.worked_days} (нерабочих: ${item.off_days})`,
      `Начислено: ${formatMoney(item.earned_total)}`,
      `Авансы: ${item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0)}`,
      `Итого баланс: ${formatMoney(item.balance)}`,
    ];
    if (item.entries.length) {
      lines.push("", "По дням:");
      item.entries.forEach((e) => {
        if (e.worked) {
          lines.push(`• ${formatDateRu(e.work_date)} (+${formatMoney(e.daily_rate)}): ${e.description || "Рабочий день"}`);
        } else {
          lines.push(`• ${formatDateRu(e.work_date)} (не работал, 0 ${state.currency})${e.description ? `: ${e.description}` : ""}`);
        }
      });
    }
    if (item.advances.length) {
      lines.push("", "Авансы:");
      item.advances.forEach((a) => {
        lines.push(`• ${formatDateRu(a.advance_date)}: −${formatMoney(a.amount)}${a.comment ? ` (${a.comment})` : ""}`);
      });
    }
    return lines.join("\n");
  }

  function buildFullReport() {
    if (!state.payroll || !state.payroll.items.length) return "";
    const t = state.payroll.totals;
    const lines = [`Ведомость за ${formatMonthLabel(state.month)}`, ""];
    state.payroll.items.forEach((item) => {
      const icon = item.is_paid ? "✅" : (item.balance < 0 ? "🔴" : "⏳");
      lines.push(
        `${icon} ${item.name}: баланс ${formatMoney(item.balance)} ` +
        `(раб. дней: ${item.worked_days}, начислено ${formatMoney(item.earned_total)}, авансы ${formatMoney(item.advances_total)})`
      );
    });
    lines.push(
      "",
      `Начислено всего: ${formatMoney(t.earned_total)}`,
      `Авансы всего: ${formatMoney(t.advances_total)}`,
      `Итого баланс: ${formatMoney(t.balance_total)}`
    );
    return lines.join("\n");
  }

  // ---------- Navigation & Events ----------

  function switchTab(tabName) {
    state.tab = tabName;
    document.querySelectorAll(".tab-panel").forEach((el) => el.classList.remove("active"));
    document.getElementById(`tab-${tabName}`).classList.add("active");

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabName);
    });

    const addBtn = document.getElementById("primaryAddBtn");
    const dayBar = document.getElementById("dayBar");
    const monthBar = document.getElementById("monthBar");

    if (tabName === "day") {
      addBtn.textContent = "+ Аванс";
      dayBar.classList.remove("hidden");
      monthBar.classList.add("hidden");
    } else if (tabName === "payroll" || tabName === "advances") {
      addBtn.textContent = "+ Аванс";
      dayBar.classList.add("hidden");
      monthBar.classList.remove("hidden");
    } else {
      addBtn.textContent = "+ Сотрудник";
      dayBar.classList.add("hidden");
      monthBar.classList.add("hidden");
    }
  }

  function bindEvents() {
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        switchTab(btn.dataset.tab);
      });
    });

    document.getElementById("primaryAddBtn").addEventListener("click", () => {
      haptic("light");
      if (state.tab === "employees") openEmployeeModal();
      else openAdvanceModal();
    });

    document.getElementById("prevDayBtn").addEventListener("click", async () => {
      haptic("light");
      state.selectedDate = shiftDate(state.selectedDate, -1);
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("nextDayBtn").addEventListener("click", async () => {
      haptic("light");
      state.selectedDate = shiftDate(state.selectedDate, 1);
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("todayBtn").addEventListener("click", async () => {
      haptic("light");
      state.selectedDate = todayStr();
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("dayLabelBtn").addEventListener("click", () => {
      const picker = document.getElementById("dayPickerInput");
      if (picker && typeof picker.showPicker === "function") {
        try { picker.showPicker(); } catch (_) {}
      }
    });

    document.getElementById("dayPickerInput").addEventListener("change", async (e) => {
      if (!e.target.value) return;
      state.selectedDate = e.target.value;
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("prevMonthBtn").addEventListener("click", async () => {
      haptic("light");
      state.month = shiftMonth(state.month, -1);
      await Promise.all([loadPayroll(), loadAdvances()]);
    });

    document.getElementById("nextMonthBtn").addEventListener("click", async () => {
      haptic("light");
      state.month = shiftMonth(state.month, 1);
      await Promise.all([loadPayroll(), loadAdvances()]);
    });

    document.getElementById("copyAllReportBtn").addEventListener("click", () => {
      const txt = buildFullReport();
      if (!txt) {
        showToast("Нет данных для отчёта");
        return;
      }
      copyText(txt);
    });

    document.getElementById("advanceEmployeeFilter").addEventListener("change", async (e) => {
      state.advanceFilterEmployee = e.target.value;
      await loadAdvances();
    });

    document.querySelectorAll("[data-close-modal]").forEach((el) => {
      el.addEventListener("click", () => closeModal(el.dataset.closeModal));
    });

    document.getElementById("statusWorkedBtn").addEventListener("click", () => setDayModalStatus(true));
    document.getElementById("statusOffBtn").addEventListener("click", () => setDayModalStatus(false));

    // Отметка дня
    document.getElementById("dayEntryForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const empId = Number(document.getElementById("dayEntryEmpId").value);
      const workDate = document.getElementById("dayEntryDate").value;
      const worked = state.dayModalWorked;
      const rateRaw = document.getElementById("dayEntryRate").value;
      const description = document.getElementById("dayEntryDesc").value.trim();

      try {
        await store.upsertDailyEntry({
          employee_id: empId,
          work_date: workDate,
          worked,
          daily_rate: worked && rateRaw !== "" ? Number(rateRaw) : null,
          description,
        });
        haptic("medium");
        showToast(worked ? "Рабочий день сохранён" : "Нерабочий день отмечен");
        closeModal("dayEntryModal");
        await Promise.all([loadDaySheet(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("dayEntryClearBtn").addEventListener("click", async () => {
      const empId = Number(document.getElementById("dayEntryEmpId").value);
      const workDate = document.getElementById("dayEntryDate").value;
      try {
        await store.deleteDailyEntry(empId, workDate);
        showToast("Отметка дня снята");
        closeModal("dayEntryModal");
        await Promise.all([loadDaySheet(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Сотрудник
    document.getElementById("employeeForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const submitBtn = e.target.querySelector('button[type="submit"]');
      if (submitBtn.disabled) return;
      submitBtn.disabled = true;

      const id = document.getElementById("empIdInput").value;
      const payload = {
        name: document.getElementById("empNameInput").value.trim(),
        position: document.getElementById("empPositionInput").value.trim(),
        daily_rate: Number(document.getElementById("empRateInput").value || 0),
        note: document.getElementById("empNoteInput").value.trim(),
      };
      try {
        if (id) {
          await store.updateEmployee(Number(id), payload);
          showToast("Данные сотрудника обновлены");
        } else {
          await store.createEmployee(payload);
          showToast("Сотрудник добавлен");
        }
        haptic("medium");
        closeModal("employeeModal");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        submitBtn.disabled = false;
      }
    });

    document.getElementById("empDeleteBtn").addEventListener("click", async () => {
      const id = Number(document.getElementById("empIdInput").value);
      const empName = document.getElementById("empNameInput").value.trim() || "сотрудника";
      if (!id) return;
      const msg = `Удалить «${empName}» безвозвратно вместе со всеми его отметками и авансами?`;
      const confirmed = await new Promise((resolve) => {
        if (tg && typeof tg.showConfirm === "function") {
          try {
            tg.showConfirm(msg, (ok) => resolve(Boolean(ok)));
            return;
          } catch (_) {}
        }
        resolve(window.confirm(msg));
      });
      if (!confirmed) return;
      try {
        await store.deleteEmployee(id);
        haptic("medium");
        showToast("Сотрудник удалён");
        closeModal("employeeModal");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });

    // Аванс
    document.getElementById("advanceForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("advIdInput").value;
      const payload = {
        employee_id: Number(document.getElementById("advEmployeeInput").value),
        advance_date: document.getElementById("advDateInput").value,
        amount: Number(document.getElementById("advAmountInput").value || 0),
        comment: document.getElementById("advCommentInput").value.trim(),
      };
      try {
        if (id) {
          await store.updateAdvance(Number(id), payload);
          showToast("Аванс обновлён");
        } else {
          await store.createAdvance(payload);
          showToast("Аванс записан");
        }
        haptic("medium");
        closeModal("advanceModal");
        await Promise.all([loadAdvances(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("advDeleteBtn").addEventListener("click", async () => {
      const id = Number(document.getElementById("advIdInput").value);
      if (!id) return;
      try {
        await store.deleteAdvance(id);
        showToast("Аванс удалён");
        closeModal("advanceModal");
        await Promise.all([loadAdvances(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Детализация
    document.getElementById("detailCopyBtn").addEventListener("click", () => {
      if (state.detailItem) copyText(buildEmployeeReport(state.detailItem));
    });

    document.getElementById("detailAddAdvBtn").addEventListener("click", () => {
      const empId = state.detailItem ? state.detailItem.employee_id : null;
      closeModal("detailModal");
      openAdvanceModal(null, empId);
    });

    // Резервная копия
    document.getElementById("exportBackupBtn").addEventListener("click", async () => {
      try {
        const backup = await store.exportBackup();
        const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `payroll-backup-${todayStr()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast("Резервная копия сохранена");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("importBackupBtn").addEventListener("click", () => {
      document.getElementById("importBackupInput").click();
    });

    document.getElementById("importBackupInput").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        await store.importBackup(parsed);
        showToast("Данные восстановлены из копии");
        await refreshAll();
      } catch (err) {
        showToast(err.message || "Ошибка чтения файла копии");
      } finally {
        e.target.value = "";
      }
    });
  }

  // ---------- Init ----------

  async function init() {
    bindEvents();
    updateLiveClock();
    setInterval(updateLiveClock, 15000);
    try {
      await store.init();
      const cfg = store.getConfig();
      state.currency = cfg.currency || "₽";
      await refreshAll();
    } catch (err) {
      showToast(err.message || "Ошибка инициализации");
    }
  }

  init();
})();
