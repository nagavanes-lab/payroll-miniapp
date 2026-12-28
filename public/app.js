/* Telegram Mini App — Cloudflare Workers + D1 + OTP Auth + Admin Panel */
(() => {
  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
    try {
      if (typeof tg.disableVerticalSwipes === "function") tg.disableVerticalSwipes();
      if (typeof tg.setHeaderColor === "function") tg.setHeaderColor("#0a1019");
      if (typeof tg.setBackgroundColor === "function") tg.setBackgroundColor("#0a1019");
      if (typeof tg.setBottomBarColor === "function") tg.setBottomBarColor("#0e1622");
    } catch (_) {}
  }

  const SESSION_KEY = "zp_cf_session_token";

  const state = {
    tab: "day",
    selectedDate: todayStr(),
    month: currentMonthStr(),
    currency: "₽",
    isAdmin: false,
    isViewer: false,
    user: null,
    viewerMonth: currentMonthStr(),
    viewerData: null,
    employees: [],
    daySheet: null,
    payroll: null,
    advances: [],
    allowedUsers: [],
    detailItem: null,
    advanceFilterEmployee: "",
    dayModalWorked: true,
    dayModalDefaultRate: 0,
    dayModalShiftHours: 8,
    empCal: {
      employeeId: null,
      month: currentMonthStr(),
      mode: "quick", // "quick" | "edit"
      data: null,
    },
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
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    el.textContent = `${now.getDate()} ${MONTHS_GEN_RU[now.getMonth()]} ${now.getFullYear()} • ${hh}:${mm}`;
  }

  function formatMonthLabel(monthStr) {
    const [y, m] = monthStr.split("-").map(Number);
    return `${MONTHS_RU[m - 1]} ${y}`;
  }

  function formatDateRu(isoDate) {
    if (!isoDate) return "";
    const p = isoDate.split("-");
    return p.length === 3 ? `${p[2]}.${p[1]}.${p[0]}` : isoDate;
  }

  function parseAmount(raw) {
    const cleaned = String(raw ?? "")
      .replace(/[\s\u00A0]+/g, "")
      .replace(",", ".");
    if (cleaned === "") return NaN;
    const num = Number(cleaned);
    return Number.isFinite(num) ? num : NaN;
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

  function confirmDialog(msg) {
    return new Promise((resolve) => {
      if (tg && typeof tg.showConfirm === "function") {
        try {
          tg.showConfirm(msg, (ok) => resolve(Boolean(ok)));
          return;
        } catch (_) {}
      }
      resolve(window.confirm(msg));
    });
  }

  let toastTimer = null;
  function showToast(message) {
    const el = document.getElementById("toast");
    el.textContent = message;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  async function api(path, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    if (tg && tg.initData) {
      headers["X-Telegram-Init-Data"] = tg.initData;
    }
    const token = localStorage.getItem(SESSION_KEY) || "";
    if (token) {
      headers["X-Session-Token"] = token;
    }
    const method = (options.method || "GET").toUpperCase();
    const canRetry = method === "GET" || method === "PUT";
    let resp;
    try {
      resp = await fetch(path, { ...options, headers });
    } catch (netErr) {
      if (canRetry) {
        await new Promise((r) => setTimeout(r, 350));
        resp = await fetch(path, { ...options, headers });
      } else {
        throw new Error("Нет связи с сервером. Попробуйте ещё раз.");
      }
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data.error || `Ошибка сервера (${resp.status})`);
      err.code = data.code;
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  // ---------- Screens ----------

  function showScreen(screenId) {
    ["loadingScreen", "deniedScreen", "otpScreen", "viewerApp", "app"].forEach((id) => {
      document.getElementById(id).classList.toggle("hidden", id !== screenId);
    });
  }

  async function checkAuthAndBoot() {
    showScreen("loadingScreen");
    try {
      const res = await api("/api/auth/status");
      if (res.status === "not_allowed") {
        const u = res.user || {};
        const info = `ID: ${u.id || "—"}${u.username ? `\nUsername: @${u.username}` : ""}`;
        document.getElementById("deniedUserBox").textContent = info;
        document.getElementById("copyMyInfoBtn").onclick = () => copyText(info);
        showScreen("deniedScreen");
        return;
      }

      if (res.status === "chat_auth_required" || res.status === "otp_required") {
        state.user = res.user;
        const name = (res.user && res.user.first_name) || "пользователь";
        document.getElementById("otpGreeting").textContent =
          `${name}, сначала пройдите авторизацию кодом в чате с ботом — пока она не завершена, приложение закрыто.`;
        showScreen("otpScreen");
        return;
      }

      if (res.status === "authenticated") {
        state.user = res.user;
        state.isAdmin = Boolean(res.is_admin);
        state.isViewer = Boolean(res.is_viewer);
        state.currency = res.currency || "₽";

        if (state.isViewer) {
          showScreen("viewerApp");
          await loadViewerCalendar();
          return;
        }

        document.getElementById("adminNavBtn").classList.toggle("hidden", !state.isAdmin);
        showScreen("app");
        updateLiveClock();
        setInterval(updateLiveClock, 15000);
        await refreshAll();
        return;
      }
    } catch (err) {
      document.getElementById("deniedText").textContent =
        err.message || "Откройте приложение внутри Telegram.";
      document.getElementById("deniedUserBox").textContent = "Требуется запуск из Telegram";
      showScreen("deniedScreen");
    }
  }

  // ---------- Data Loading ----------

  async function loadEmployees() {
    const res = await api("/api/employees");
    state.employees = res.items || [];
    populateEmployeeSelects();
    renderEmployees();
  }

  async function loadDaySheet() {
    document.getElementById("dayLabelBtn").textContent = formatDayLabel(state.selectedDate);
    document.getElementById("dayPickerInput").value = state.selectedDate;
    document.getElementById("todayBtn").classList.toggle("hidden", state.selectedDate === todayStr());
    state.daySheet = await api(`/api/day?date=${encodeURIComponent(state.selectedDate)}`);
    renderDaySheet();
  }

  async function loadPayroll() {
    document.getElementById("monthLabel").textContent = formatMonthLabel(state.month);
    state.payroll = await api(`/api/payroll?month=${encodeURIComponent(state.month)}`);
    renderPayroll();
  }

  async function loadAdvances() {
    const params = new URLSearchParams({ month: state.month });
    if (state.advanceFilterEmployee) params.set("employee_id", state.advanceFilterEmployee);
    const res = await api(`/api/advances?${params.toString()}`);
    state.advances = res.items || [];
    renderAdvances();
  }

  async function loadAllowedUsers() {
    if (!state.isAdmin) return;
    const res = await api("/api/admin/users");
    state.allowedUsers = res.items || [];
    renderAllowedUsers();
  }

  async function refreshAll() {
    const tasks = [loadEmployees(), loadDaySheet(), loadPayroll(), loadAdvances()];
    if (state.isAdmin) tasks.push(loadAllowedUsers());
    await Promise.all(tasks);
  }

  // ---------- Rendering ----------

  function populateEmployeeSelects() {
    const filterSel = document.getElementById("advanceEmployeeFilter");
    const prev = filterSel.value;
    filterSel.innerHTML = `<option value="">Все сотрудники</option>` +
      state.employees.map((e) => `<option value="${e.id}">${escapeHtml(e.name)}</option>`).join("");
    filterSel.value = prev;

    const advSel = document.getElementById("advEmployeeInput");
    advSel.innerHTML = state.employees.length
      ? state.employees
          .map((e) => `<option value="${e.id}">${escapeHtml(e.name)} (${formatMoney(e.daily_rate)}/день)</option>`)
          .join("")
      : `<option value="">Сначала добавьте сотрудника</option>`;

    const accessEmpSel = document.getElementById("accessEmployeeInput");
    if (accessEmpSel) {
      accessEmpSel.innerHTML = state.employees.length
        ? state.employees.map((e) => `<option value="${e.id}">${escapeHtml(e.name)}</option>`).join("")
        : `<option value="">Сначала добавьте сотрудника во вкладке «Люди»</option>`;
    }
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
        const extraTags = [];
        if (item.status === "worked") {
          cardCls += " card-worked";
          const shiftH = Number(item.shift_hours || 8);
          const workedH = Number(item.worked_hours || shiftH);
          if (workedH > 0 && workedH < shiftH) {
            extraTags.push(`<span class="badge pill-warning">🕒 ${workedH}/${shiftH}ч</span>`);
          }
          if (item.overtime_hours > 0) {
            extraTags.push(`<span class="badge pill-success">⏱ +${item.overtime_hours}ч (+${formatMoney(item.overtime_pay)})</span>`);
          }
          statusBadge = `<span class="badge pill-success">+${formatMoney(item.earned)}</span>`;
        } else if (item.status === "off") {
          cardCls += " card-off";
          statusBadge = `<span class="badge pill-danger">Не работал • 0 ${state.currency}</span>`;
        }
        const tagsBlock = extraTags.length ? `<div class="card-tags">${extraTags.join("")}</div>` : "";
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
            ${tagsBlock}
            ${descBlock}
            <div class="quick-actions">
              <button class="btn btn-sm ${item.status === "worked" ? "btn-success" : "btn-ghost"}" type="button" data-quick-worked="${item.employee_id}">✅ Работал</button>
              <button class="btn btn-sm ${item.status === "off" ? "btn-danger-ghost" : "btn-ghost"}" type="button" data-quick-off="${item.employee_id}">🚫 Не работал</button>
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-day-emp]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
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
          await api("/api/day", {
            method: "PUT",
            body: JSON.stringify({
              employee_id: empId,
              work_date: state.selectedDate,
              worked: false,
              description: "Не работал",
            }),
          });
          haptic("medium");
          showToast(`${item.name}: нерабочий день (0 ${state.currency})`);
          await Promise.all([loadDaySheet(), loadPayroll()]);
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    renderDayGuests(sheet.guests || []);
  }

  function renderDayGuests(guests) {
    const list = document.getElementById("dayGuestsList");
    if (!guests.length) {
      list.innerHTML = `<div class="empty-state" style="padding:16px;"><p style="margin:0;">Посторонних работников на этот день нет</p></div>`;
      return;
    }

    list.innerHTML = guests
      .map((g) => `
        <div class="card card-clickable card-guest" data-edit-guest="${g.id}">
          <div class="card-top">
            <div>
              <h3 class="card-title">${escapeHtml(g.name)} <span class="badge pill-warning">Разовый</span></h3>
              <p class="card-sub">${g.is_paid ? "Оплачено ✓" : "К оплате"}</p>
            </div>
            <div class="card-amount text-success">+${formatMoney(g.daily_rate)}</div>
          </div>
          ${g.description ? `<p class="work-desc">${escapeHtml(g.description)}</p>` : ""}
          <div class="card-footer">
            <span class="badge ${g.is_paid ? "pill-success" : "pill-warning"}">${g.is_paid ? "Оплачено" : "Не оплачено"}</span>
            <button
              class="btn btn-sm ${g.is_paid ? "btn-ghost" : "btn-success"}"
              type="button"
              data-toggle-guest-paid="${g.id}"
              data-next-paid="${g.is_paid ? "0" : "1"}"
            >${g.is_paid ? "Снять оплату" : "Оплачено"}</button>
          </div>
        </div>
      `)
      .join("");

    list.querySelectorAll("[data-edit-guest]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const g = guests.find((x) => x.id === Number(card.dataset.editGuest));
        if (g) openGuestModal(g);
      });
    });

    list.querySelectorAll("[data-toggle-guest-paid]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        try {
          await api(`/api/guests/${btn.dataset.toggleGuestPaid}`, {
            method: "PUT",
            body: JSON.stringify({ is_paid: btn.dataset.nextPaid === "1" }),
          });
          haptic("medium");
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
    const sumBalEl = document.getElementById("sumBalance");
    sumBalEl.textContent = formatMoney(t.balance_total);
    const balCard = sumBalEl.closest(".summary-card");
    if (balCard) {
      balCard.classList.toggle("summary-card-danger", t.balance_total < 0);
      balCard.classList.toggle("summary-card-accent", t.balance_total >= 0);
    }
    document.getElementById("sumEarned").textContent = formatMoney(t.earned_total);
    document.getElementById("sumAdvances").textContent = t.advances_total > 0 ? `−${formatMoney(t.advances_total)}` : formatMoney(0);
    document.getElementById("sumWorkedMeta").textContent = `Отработано смен: ${t.worked_days} • Закрыто: ${t.paid_count} из ${t.employees_count}`;

    const list = document.getElementById("payrollList");
    if (!data.items.length) {
      list.innerHTML = `<div class="empty-state"><p>Нет сотрудников для расчёта.</p></div>`;
      return;
    }

    list.innerHTML = data.items
      .map((item) => {
        const isNeg = item.balance < 0;
        const balanceCls = isNeg ? "text-danger" : (item.balance > 0 ? "text-success" : "");
        const cardCls = isNeg ? "card card-clickable card-negative" : "card card-clickable";
        let statusBadge = `<span class="badge pill-warning">К выплате</span>`;
        if (item.is_paid) statusBadge = `<span class="badge pill-success">Закрыто ✓</span>`;
        else if (isNeg) statusBadge = `<span class="badge pill-danger">Долг по авансу</span>`;
        else if (item.balance === 0) statusBadge = `<span class="badge pill-muted">Баланс 0</span>`;

        const allTimeNote = item.all_time_balance !== item.balance
          ? `<span>Общий баланс: <b class="${item.all_time_balance < 0 ? "text-danger" : ""}">${formatMoney(item.all_time_balance)}</b></span>`
          : "";

        return `
          <div class="${cardCls}" data-detail-emp="${item.employee_id}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(item.name)}</h3>
                <p class="card-sub">Раб. дней: <b>${item.worked_days}</b>${item.off_days ? ` • не раб.: ${item.off_days}` : ""} • ставка ${formatMoney(item.daily_rate)}</p>
              </div>
              <div class="card-amount ${balanceCls}">${formatMoney(item.balance)}</div>
            </div>
            <div class="card-breakdown">
              <span>Начислено: <b>${formatMoney(item.earned_total)}</b></span>
              ${item.overtime_hours_total > 0 ? `<span>Переработка: <b>+${formatMoney(item.overtime_pay_total)} (${item.overtime_hours_total} ч)</b></span>` : ""}
              <span>Авансы: <b class="${item.advances_total > 0 ? "text-danger" : ""}">${item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0)}</b></span>
              ${allTimeNote}
            </div>
            <div class="card-footer">
              ${statusBadge}
              <div style="display:flex; gap:6px;">
                <button class="btn btn-sm btn-ghost" type="button" data-quick-adv="${item.employee_id}">+ Аванс</button>
                <button class="btn btn-sm ${item.is_paid ? "btn-ghost" : "btn-success"}" type="button" data-toggle-payout="${item.employee_id}" data-next-paid="${item.is_paid ? "0" : "1"}">${item.is_paid ? "Снять" : "Выплачено"}</button>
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
        try {
          await api("/api/payouts", {
            method: "POST",
            body: JSON.stringify({
              employee_id: Number(btn.dataset.togglePayout),
              month: state.month,
              paid: btn.dataset.nextPaid === "1",
            }),
          });
          haptic("medium");
          await loadPayroll();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    // Разовые работники за месяц (отдельно от постоянного персонала)
    const guests = data.guests || [];
    const guestSec = document.getElementById("payrollGuestsSection");
    if (!guests.length) {
      guestSec.classList.add("hidden");
    } else {
      guestSec.classList.remove("hidden");
      document.getElementById("payrollGuestsTotalBadge").textContent = formatMoney(t.guests_total || 0);
      const gList = document.getElementById("payrollGuestsList");
      gList.innerHTML = guests
        .map((g) => `
          <div class="card card-guest">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(g.name)}</h3>
                <p class="card-sub">📅 ${formatDateRu(g.work_date)} • ${g.is_paid ? "Оплачено ✓" : "К оплате"}</p>
              </div>
              <div class="card-amount">${formatMoney(g.daily_rate)}</div>
            </div>
            ${g.description ? `<p class="work-desc">${escapeHtml(g.description)}</p>` : ""}
          </div>
        `)
        .join("");
    }
  }

  function renderAdvances() {
    const total = state.advances.reduce((acc, a) => acc + Number(a.amount || 0), 0);
    document.getElementById("advancesSumValue").textContent = total > 0 ? `−${formatMoney(total)}` : formatMoney(0);
    document.getElementById("advancesCountBadge").textContent = `${state.advances.length} шт.`;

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
              <div class="adv-meta-row"><span>📅 ${formatDateRu(adv.advance_date)}</span></div>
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
    const list = document.getElementById("employeesList");
    if (!state.employees.length) {
      list.innerHTML = `
        <div class="empty-state">
          <p>Список сотрудников пуст.</p>
          <button class="btn btn-primary btn-sm" type="button" id="emptyEmpBtn">+ Добавить сотрудника</button>
        </div>
      `;
      document.getElementById("emptyEmpBtn").addEventListener("click", () => openEmployeeModal());
      return;
    }

    list.innerHTML = state.employees
      .map((emp) => `
        <div class="card card-clickable" data-edit-emp="${emp.id}">
          <div class="card-top">
            <div>
              <h3 class="card-title">${escapeHtml(emp.name)}</h3>
              <p class="card-sub">${escapeHtml(emp.position || "Сотрудник")}${Number(emp.overtime_rate) > 0 ? ` • перераб. ${formatMoney(emp.overtime_rate)}/ч` : ""}</p>
            </div>
            <div class="card-amount">${formatMoney(emp.daily_rate)}<div class="card-sub">в день</div></div>
          </div>
          ${emp.note ? `<p class="work-desc text-hint">${escapeHtml(emp.note)}</p>` : ""}
          <div class="card-footer">
            <span class="card-sub">Нажмите для редактирования</span>
            <button class="btn btn-sm btn-primary" type="button" data-open-cal="${emp.id}">📅 Календарь дней</button>
          </div>
        </div>
      `)
      .join("");

    list.querySelectorAll("[data-edit-emp]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("[data-open-cal]")) return;
        const emp = state.employees.find((x) => x.id === Number(card.dataset.editEmp));
        if (emp) openEmployeeModal(emp);
      });
    });

    list.querySelectorAll("[data-open-cal]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        haptic("light");
        openEmployeeCalendar(Number(btn.dataset.openCal), state.month);
      });
    });
  }

  function renderAllowedUsers() {
    document.getElementById("allowedUsersCount").textContent = String(state.allowedUsers.length);
    const list = document.getElementById("allowedUsersList");
    list.innerHTML = state.allowedUsers
      .map((u) => {
        const title = u.label || (u.username ? `@${u.username}` : `ID ${u.telegram_id}`);
        const subParts = [];
        if (u.username) subParts.push(`@${u.username}`);
        if (u.telegram_id) subParts.push(`ID: ${u.telegram_id}`);
        const roleBadge = u.role === "owner"
          ? `<span class="badge pill-success">Владелец</span>`
          : u.role === "admin"
            ? `<span class="badge pill-warning">Админ</span>`
            : u.role === "viewer"
              ? `<span class="badge pill-muted">👁 ${escapeHtml(u.employee_name || "Просмотр")}</span>`
              : `<span class="badge pill-muted">Доступ</span>`;
        const sessBadge = u.active_sessions > 0
          ? `<span class="badge pill-success">Авторизован</span>`
          : `<span class="badge pill-muted">Ждёт код</span>`;

        return `
          <div class="card">
            <div class="card-top">
              <div>
                <h3 class="card-title">${escapeHtml(title)}</h3>
                <p class="card-sub">${escapeHtml(subParts.join(" • ") || "Ожидает первого входа")}</p>
              </div>
              ${roleBadge}
            </div>
            <div class="card-footer">
              ${sessBadge}
              ${u.role !== "owner"
                ? `<button class="btn btn-sm btn-danger-ghost" type="button" data-del-access="${u.id}">Удалить доступ</button>`
                : `<span class="card-sub">Главный админ</span>`
              }
            </div>
          </div>
        `;
      })
      .join("");

    list.querySelectorAll("[data-del-access]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const ok = await confirmDialog("Удалить доступ этому пользователю? Его текущая сессия сразу закроется.");
        if (!ok) return;
        try {
          await api(`/api/admin/users/${btn.dataset.delAccess}`, { method: "DELETE" });
          haptic("medium");
          showToast("Доступ удалён");
          await loadAllowedUsers();
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  // ---------- Viewer Mode (Read-Only Personal Calendar) ----------

  async function loadViewerCalendar() {
    document.getElementById("viewerMonthLabel").textContent = formatMonthLabel(state.viewerMonth);
    document.getElementById("viewerDayDetail").classList.add("hidden");
    try {
      state.viewerData = await api(`/api/my-calendar?month=${encodeURIComponent(state.viewerMonth)}`);
      renderViewerCalendar();
    } catch (err) {
      document.getElementById("viewerCalGrid").innerHTML =
        `<div class="empty-state" style="grid-column: 1 / -1;"><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function renderViewerCalendar() {
    const data = state.viewerData;
    if (!data) return;
    const emp = data.employee;
    const s = data.summary;

    document.getElementById("viewerTitle").textContent = emp.name;
    document.getElementById("viewerSubtitle").textContent =
      `${emp.position ? `${emp.position} • ` : ""}ставка ${formatMoney(emp.daily_rate)}/день`;
    document.getElementById("viewerWorkedDays").textContent = `${s.worked_days} дн.`;
    document.getElementById("viewerEarned").textContent = formatMoney(s.earned_total);
    document.getElementById("viewerAdvances").textContent =
      s.advances_total > 0 ? `−${formatMoney(s.advances_total)}` : formatMoney(0);
    document.getElementById("viewerBalance").textContent = formatMoney(s.balance);

    const balCard = document.getElementById("viewerBalanceCard");
    balCard.classList.toggle("mini-stat-danger", s.balance < 0);
    balCard.classList.toggle("mini-stat-accent", s.balance >= 0);

    const noteParts = [];
    if (s.overtime_hours_total > 0) noteParts.push(`переработка +${formatMoney(s.overtime_pay_total)} (${s.overtime_hours_total} ч)`);
    if (s.all_time_balance !== s.balance) noteParts.push(`общий баланс: ${formatMoney(s.all_time_balance)}`);
    if (s.is_paid) noteParts.push("месяц закрыт ✓");
    document.getElementById("viewerBalanceNote").textContent = noteParts.join(" • ");

    const entriesByDate = {};
    (data.entries || []).forEach((e) => { entriesByDate[e.work_date] = e; });

    const advsByDate = {};
    const advSumByDate = {};
    (data.advances || []).forEach((a) => {
      (advsByDate[a.advance_date] ||= []).push(a);
      advSumByDate[a.advance_date] = (advSumByDate[a.advance_date] || 0) + Number(a.amount || 0);
    });

    const [y, m] = data.month.split("-").map(Number);
    const firstDow = new Date(y, m - 1, 1).getDay();
    const offset = (firstDow + 6) % 7;
    const daysInMonth = new Date(y, m, 0).getDate();
    const today = todayStr();

    const cells = [];
    for (let i = 0; i < offset; i++) cells.push(`<div class="cal-cell cal-cell-empty"></div>`);

    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const entry = entriesByDate[iso] || null;
      const advDaySum = advSumByDate[iso] || 0;
      const cls = ["cal-cell"];
      if (iso === today) cls.push("cal-cell-today");

      let amtText = "";
      if (entry) {
        if (entry.worked) {
          cls.push("cal-cell-worked");
          const hasCustom = Number(entry.daily_rate) !== Number(emp.daily_rate) || Number(entry.overtime_hours) > 0;
          amtText = `${formatCompactAmt(entry.earned)}${hasCustom ? "*" : ""}`;
        } else {
          cls.push("cal-cell-off");
          amtText = "вых";
        }
      }
      const advBadge = advDaySum > 0 ? `<span class="cal-day-adv">−${formatCompactAmt(advDaySum)}</span>` : "";

      cells.push(`
        <button class="${cls.join(" ")}" type="button" data-vcal-date="${iso}">
          <span class="cal-day-num">${day}</span>
          ${amtText ? `<span class="cal-day-amt">${escapeHtml(amtText)}</span>` : ""}
          ${advBadge}
        </button>
      `);
    }

    const grid = document.getElementById("viewerCalGrid");
    grid.innerHTML = cells.join("");

    grid.querySelectorAll("[data-vcal-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        haptic("light");
        grid.querySelectorAll(".cal-cell-selected").forEach((el) => el.classList.remove("cal-cell-selected"));
        btn.classList.add("cal-cell-selected");

        const iso = btn.dataset.vcalDate;
        const entry = entriesByDate[iso] || null;
        const dayAdvs = advsByDate[iso] || [];
        const box = document.getElementById("viewerDayDetail");
        box.classList.remove("hidden");

        let statusHtml = `<span class="badge pill-muted">Нет отметки</span>`;
        const tags = [];
        let descHtml = "";
        if (entry) {
          if (entry.worked) {
            statusHtml = `<span class="badge pill-success">+${formatMoney(entry.earned)}</span>`;
            const sh = Number(entry.shift_hours || emp.shift_hours || 8);
            const wh = Number(entry.worked_hours || sh);
            if (wh > 0 && wh < sh) tags.push(`<span class="badge pill-warning">🕒 ${wh}/${sh}ч</span>`);
            if (entry.overtime_hours > 0) {
              tags.push(`<span class="badge pill-success">⏱ перераб. +${entry.overtime_hours}ч (+${formatMoney(entry.overtime_pay)})</span>`);
            }
          } else {
            statusHtml = `<span class="badge pill-danger">Не работал • 0 ${state.currency}</span>`;
          }
          if (entry.description) descHtml = `<p class="work-desc">${escapeHtml(entry.description)}</p>`;
        }

        const advLines = dayAdvs.map((a) =>
          `<div class="adv-comment">💸 Аванс: <b class="text-danger">−${formatMoney(a.amount)}</b>${a.comment ? ` (${escapeHtml(a.comment)})` : ""}</div>`
        ).join("");

        box.innerHTML = `
          <div class="card ${entry ? (entry.worked ? "card-worked" : "card-off") : ""}">
            <div class="card-top">
              <div>
                <h3 class="card-title">${formatDayLabel(iso)}</h3>
              </div>
              ${statusHtml}
            </div>
            ${tags.length ? `<div class="card-tags">${tags.join("")}</div>` : ""}
            ${descHtml}
            ${advLines}
          </div>
        `;
      });
    });

    const advSec = document.getElementById("viewerAdvSection");
    const advList = document.getElementById("viewerAdvList");
    const empAdvs = data.advances || [];
    if (!empAdvs.length) {
      advSec.classList.add("hidden");
    } else {
      advSec.classList.remove("hidden");
      advList.innerHTML = empAdvs
        .map((a) => `
          <div class="card adv-card">
            <div class="card-top">
              <div>
                <h3 class="card-title">📅 ${formatDateRu(a.advance_date)}</h3>
                ${a.comment ? `<p class="card-sub">${escapeHtml(a.comment)}</p>` : ""}
              </div>
              <div class="card-amount text-danger">−${formatMoney(a.amount)}</div>
            </div>
          </div>
        `)
        .join("");
    }
  }

  // ---------- Modals ----------

  function showModal(id) { document.getElementById(id).classList.remove("hidden"); }
  function closeModal(id) { document.getElementById(id).classList.add("hidden"); }

  function recalcRateFromHours() {
    const hrs = parseAmount(document.getElementById("dayWorkedHours").value);
    const shiftH = state.dayModalShiftHours || 8;
    const defRate = state.dayModalDefaultRate || 0;
    if (!Number.isNaN(hrs) && hrs >= 0 && shiftH > 0 && defRate > 0) {
      const ratio = Math.min(hrs, shiftH) / shiftH;
      const calcRate = Math.round(defRate * ratio * 100) / 100;
      document.getElementById("dayEntryRate").value = String(calcRate);
    }
    updateDayCalcPreview();
  }

  function updateDayCalcPreview() {
    const el = document.getElementById("dayCalcPreview");
    if (!el) return;
    if (!state.dayModalWorked) {
      el.textContent = "Итого за день: 0 " + state.currency;
      return;
    }
    const base = parseAmount(document.getElementById("dayEntryRate").value);
    const workedH = parseAmount(document.getElementById("dayWorkedHours").value);
    const hrs = parseAmount(document.getElementById("dayOvertimeHours").value);
    const otRate = parseAmount(document.getElementById("dayOvertimeRate").value);
    const safeBase = Number.isNaN(base) ? 0 : Math.max(0, base);
    const safeHrs = Number.isNaN(hrs) ? 0 : Math.max(0, hrs);
    const safeOtRate = Number.isNaN(otRate) ? 0 : Math.max(0, otRate);
    const otPay = Math.round(safeHrs * safeOtRate * 100) / 100;
    const total = Math.round((safeBase + otPay) * 100) / 100;

    const parts = [];
    const defRate = state.dayModalDefaultRate || 0;
    const shiftH = state.dayModalShiftHours || 8;
    if (!Number.isNaN(workedH) && workedH > 0 && workedH < shiftH && defRate > safeBase) {
      const deducted = Math.round((defRate - safeBase) * 100) / 100;
      parts.push(`неполный день ${workedH}/${shiftH}ч, вычет −${formatMoney(deducted)}`);
    }
    if (safeHrs > 0) {
      parts.push(`переработка +${formatMoney(otPay)}`);
    }

    el.textContent = parts.length
      ? `Итого за день: ${formatMoney(total)} (${parts.join(" • ")})`
      : `Итого за день: ${formatMoney(total)}`;
  }

  function setDayModalStatus(worked) {
    state.dayModalWorked = worked;
    document.getElementById("statusWorkedBtn").classList.toggle("active-worked", worked);
    document.getElementById("statusOffBtn").classList.toggle("active-off", !worked);
    document.getElementById("dayHoursBox").classList.toggle("hidden", !worked);
    document.getElementById("dayRateField").classList.toggle("hidden", !worked);
    document.getElementById("dayOvertimeBox").classList.toggle("hidden", !worked);
    document.getElementById("dayDescLabel").textContent = worked ? "Какую работу выполнял" : "Причина (необязательно)";
    updateDayCalcPreview();
  }

  function formatCompactAmt(val) {
    const n = Math.round(Number(val || 0));
    if (n >= 10000) {
      return n % 1000 === 0 ? `${n / 1000}т` : `${Math.round(n / 100) / 10}т`;
    }
    if (n >= 1000 && n % 1000 === 0) return `${n / 1000}т`;
    return String(n);
  }

  function setCalMode(mode) {
    state.empCal.mode = mode;
    document.getElementById("calModeQuickBtn").classList.toggle("active-worked", mode === "quick");
    document.getElementById("calModeEditBtn").classList.toggle("active-worked", mode === "edit");
    document.getElementById("calModeAdvBtn").classList.toggle("active-adv", mode === "advance");
    if (mode === "quick") {
      document.getElementById("empCalHint").textContent =
        "Нажимайте на числа: 1-й раз — работал, 2-й — не работал, 3-й — снять";
    } else if (mode === "edit") {
      document.getElementById("empCalHint").textContent =
        "Нажмите на число, чтобы задать сумму, переработку и описание дня";
    } else {
      document.getElementById("empCalHint").textContent =
        "Нажмите на число, когда сотрудник получил аванс, чтобы записать сумму";
    }
  }

  async function loadEmployeeCalendar() {
    const { employeeId, month } = state.empCal;
    if (!employeeId) return;
    document.getElementById("empCalMonthLabel").textContent = formatMonthLabel(month);
    const data = await api(
      `/api/employee-month?employee_id=${encodeURIComponent(employeeId)}&month=${encodeURIComponent(month)}`
    );
    state.empCal.data = data;
    renderEmployeeCalendar();
  }

  async function openEmployeeCalendar(employeeId, monthStr = state.month) {
    state.empCal.employeeId = Number(employeeId);
    state.empCal.month = monthStr;
    setCalMode(state.empCal.mode || "quick");
    showModal("empCalModal");
    try {
      await loadEmployeeCalendar();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderEmployeeCalendar() {
    const data = state.empCal.data;
    if (!data) return;
    const emp = data.employee;
    const s = data.summary;

    document.getElementById("empCalTitle").textContent = emp.name;
    document.getElementById("empCalSubtitle").textContent =
      `${emp.position ? `${emp.position} • ` : ""}базовая ставка ${formatMoney(emp.daily_rate)}/день`;
    document.getElementById("empCalWorked").textContent = `${s.worked_days} дн.`;
    document.getElementById("empCalEarned").textContent = formatMoney(s.earned_total);
    document.getElementById("empCalAdvances").textContent =
      s.advances_total > 0 ? `−${formatMoney(s.advances_total)}` : formatMoney(0);
    document.getElementById("empCalBalance").textContent = formatMoney(s.balance);
    const calBalCard = document.getElementById("empCalBalanceCard");
    if (calBalCard) {
      calBalCard.classList.toggle("mini-stat-danger", s.balance < 0);
      calBalCard.classList.toggle("mini-stat-accent", s.balance >= 0);
    }

    const entriesByDate = {};
    (data.entries || []).forEach((e) => {
      entriesByDate[e.work_date] = e;
    });

    const advSumByDate = {};
    (data.advances || []).forEach((a) => {
      advSumByDate[a.advance_date] = (advSumByDate[a.advance_date] || 0) + Number(a.amount || 0);
    });

    const [y, m] = data.month.split("-").map(Number);
    const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sun..6=Sat
    const offset = (firstDow + 6) % 7; // Mon=0..Sun=6
    const daysInMonth = new Date(y, m, 0).getDate();
    const today = todayStr();

    const cells = [];
    for (let i = 0; i < offset; i++) {
      cells.push(`<div class="cal-cell cal-cell-empty"></div>`);
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const entry = entriesByDate[iso] || null;
      const advDaySum = advSumByDate[iso] || 0;
      const cls = ["cal-cell"];
      if (iso === today) cls.push("cal-cell-today");

      let amtText = "";
      if (entry) {
        if (entry.worked) {
          cls.push("cal-cell-worked");
          const hasCustom = Number(entry.daily_rate) !== Number(emp.daily_rate) || Number(entry.overtime_hours) > 0;
          amtText = `${formatCompactAmt(entry.earned)}${hasCustom ? "*" : ""}`;
        } else {
          cls.push("cal-cell-off");
          amtText = "вых";
        }
      }

      const advBadge = advDaySum > 0
        ? `<span class="cal-day-adv">−${formatCompactAmt(advDaySum)}</span>`
        : "";

      cells.push(`
        <button class="${cls.join(" ")}" type="button" data-cal-date="${iso}">
          <span class="cal-day-num">${day}</span>
          ${amtText ? `<span class="cal-day-amt">${escapeHtml(amtText)}</span>` : ""}
          ${advBadge}
        </button>
      `);
    }

    const grid = document.getElementById("empCalGrid");
    grid.innerHTML = cells.join("");

    grid.querySelectorAll("[data-cal-date]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const iso = btn.dataset.calDate;
        const entry = entriesByDate[iso] || null;

        if (state.empCal.mode === "advance") {
          haptic("light");
          openAdvanceModal(null, emp.id, iso);
          return;
        }

        if (state.empCal.mode === "edit") {
          openDayEntryModal(
            {
              employee_id: emp.id,
              name: emp.name,
              default_rate: emp.daily_rate,
              default_overtime_rate: emp.overtime_rate || 0,
              shift_hours: emp.shift_hours || 8,
              status: !entry ? "unmarked" : (entry.worked ? "worked" : "off"),
              daily_rate: entry && entry.worked ? entry.daily_rate : emp.daily_rate,
              worked_hours: entry && entry.worked ? (entry.worked_hours || emp.shift_hours || 8) : (emp.shift_hours || 8),
              overtime_hours: entry && entry.worked ? (entry.overtime_hours || 0) : 0,
              overtime_rate: entry && entry.worked && entry.overtime_rate ? entry.overtime_rate : (emp.overtime_rate || 0),
              description: entry ? entry.description : "",
            },
            null,
            iso
          );
          return;
        }

        // Режим 1 тап: пусто -> работал (базовая ставка) -> не работал (0) -> пусто
        btn.disabled = true;
        try {
          if (!entry) {
            await api("/api/day", {
              method: "PUT",
              body: JSON.stringify({
                employee_id: emp.id,
                work_date: iso,
                worked: true,
                daily_rate: emp.daily_rate,
                description: "",
              }),
            });
          } else if (entry.worked) {
            await api("/api/day", {
              method: "PUT",
              body: JSON.stringify({
                employee_id: emp.id,
                work_date: iso,
                worked: false,
                daily_rate: 0,
                description: entry.description || "Не работал",
              }),
            });
          } else {
            await api(`/api/day?employee_id=${encodeURIComponent(emp.id)}&date=${encodeURIComponent(iso)}`, {
              method: "DELETE",
            });
          }
          haptic("light");
          await Promise.all([loadEmployeeCalendar(), loadDaySheet(), loadPayroll()]);
        } catch (err) {
          showToast(err.message);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Список авансов сотрудника за этот месяц под календарём
    const advSec = document.getElementById("empCalAdvSection");
    const advList = document.getElementById("empCalAdvList");
    const empAdvs = data.advances || [];
    if (!empAdvs.length) {
      advSec.classList.add("hidden");
    } else {
      advSec.classList.remove("hidden");
      advList.innerHTML = empAdvs
        .map((a) => `
          <div class="card card-clickable adv-card" data-cal-edit-adv="${a.id}">
            <div class="card-top">
              <div>
                <h3 class="card-title">📅 ${formatDateRu(a.advance_date)}</h3>
                ${a.comment ? `<p class="card-sub">${escapeHtml(a.comment)}</p>` : ""}
              </div>
              <div class="card-amount text-danger">−${formatMoney(a.amount)}</div>
            </div>
          </div>
        `)
        .join("");

      advList.querySelectorAll("[data-cal-edit-adv]").forEach((card) => {
        card.addEventListener("click", () => {
          const adv = empAdvs.find((x) => x.id === Number(card.dataset.calEditAdv));
          if (adv) openAdvanceModal(adv);
        });
      });
    }
  }

  function openDayEntryModal(item, forceWorked = null, customDate = null) {
    const targetDate = customDate || state.selectedDate;
    const shiftH = Number(item.shift_hours || 8) || 8;
    state.dayModalDefaultRate = Number(item.default_rate || 0);
    state.dayModalShiftHours = shiftH;

    document.getElementById("dayEntryTitle").textContent = item.name;
    document.getElementById("dayEntrySubtitle").textContent = formatDayLabel(targetDate);
    document.getElementById("dayEntryEmpId").value = String(item.employee_id);
    document.getElementById("dayEntryDate").value = targetDate;
    document.getElementById("dayWorkedHoursLabel").textContent = `Отработано часов (из ${shiftH} ч)`;
    document.getElementById("dayWorkedHours").value = String(
      item.status === "worked" && item.worked_hours ? item.worked_hours : shiftH
    );
    document.getElementById("dayEntryRate").value = String(item.status === "worked" ? item.daily_rate : item.default_rate);
    const otHrsVal = item.status === "worked" ? Number(item.overtime_hours || 0) : 0;
    document.getElementById("dayOvertimeHours").value = otHrsVal > 0 ? String(otHrsVal) : "";
    const otRateVal = item.status === "worked" && Number(item.overtime_rate) > 0
      ? Number(item.overtime_rate)
      : Number(item.default_overtime_rate || 0);
    document.getElementById("dayOvertimeRate").value = otRateVal > 0 ? String(otRateVal) : "";
    document.getElementById("dayEntryDesc").value = item.description || "";
    document.getElementById("dayEntryClearBtn").classList.toggle("hidden", item.status === "unmarked");
    setDayModalStatus(forceWorked !== null ? forceWorked : item.status !== "off");
    showModal("dayEntryModal");
  }

  function openEmployeeModal(emp = null) {
    document.getElementById("employeeModalTitle").textContent = emp ? "Редактировать сотрудника" : "Новый сотрудник";
    document.getElementById("empIdInput").value = emp ? emp.id : "";
    document.getElementById("empNameInput").value = emp ? emp.name : "";
    document.getElementById("empPositionInput").value = emp ? emp.position : "";
    document.getElementById("empRateInput").value = emp ? emp.daily_rate : "";
    document.getElementById("empShiftHoursInput").value = emp ? (emp.shift_hours || 8) : "8";
    const empOtVal = emp ? Number(emp.overtime_rate || 0) : 0;
    document.getElementById("empOvertimeRateInput").value = empOtVal > 0 ? String(empOtVal) : "";
    document.getElementById("empNoteInput").value = emp ? emp.note : "";
    document.getElementById("empDeleteBtn").classList.toggle("hidden", !emp);
    showModal("employeeModal");
  }

  function openAdvanceModal(adv = null, preselectedEmpId = null, customDate = null) {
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
      : preselectedEmpId ? String(preselectedEmpId) : String(state.employees[0].id);
    const defaultDate = customDate
      ? customDate
      : (state.tab === "day"
          ? state.selectedDate
          : (state.month === currentMonthStr() ? todayStr() : `${state.month}-01`));
    document.getElementById("advDateInput").value = adv ? adv.advance_date : defaultDate;
    document.getElementById("advAmountInput").value = adv ? adv.amount : "";
    document.getElementById("advCommentInput").value = adv ? adv.comment : "";
    document.getElementById("advDeleteBtn").classList.toggle("hidden", !adv);
    showModal("advanceModal");
  }

  function openGuestModal(guest = null) {
    document.getElementById("guestModalTitle").textContent = guest ? "Редактировать разового работника" : "Разовый работник";
    document.getElementById("guestModalSubtitle").textContent = `${formatDayLabel(guest ? guest.work_date : state.selectedDate)} • не попадает в персонал`;
    document.getElementById("guestIdInput").value = guest ? guest.id : "";
    document.getElementById("guestDateInput").value = guest ? guest.work_date : state.selectedDate;
    document.getElementById("guestNameInput").value = guest ? guest.name : "";
    document.getElementById("guestRateInput").value = guest ? guest.daily_rate : "";
    document.getElementById("guestDescInput").value = guest ? guest.description : "";
    document.getElementById("guestPaidInput").checked = guest ? Boolean(guest.is_paid) : false;
    document.getElementById("guestDeleteBtn").classList.toggle("hidden", !guest);
    showModal("guestModal");
  }

  function openDetailModal(item) {
    state.detailItem = item;
    document.getElementById("detailTitle").textContent = item.name;
    document.getElementById("detailSubtitle").textContent = `${formatMonthLabel(state.month)} • ставка ${formatMoney(item.daily_rate)}/день`;
    const balCls = item.balance < 0 ? "text-danger" : (item.balance > 0 ? "text-success" : "");
    const daysHtml = item.entries.length
      ? item.entries.map((e) => {
          const shiftH = Number(e.shift_hours || item.shift_hours || 8);
          const workedH = Number(e.worked_hours || shiftH);
          const tags = [];
          if (e.worked && workedH > 0 && workedH < shiftH) {
            tags.push(`<span class="badge pill-warning">🕒 ${workedH}/${shiftH}ч</span>`);
          }
          if (e.worked && e.overtime_hours > 0) {
            tags.push(`<span class="badge pill-success">⏱ +${e.overtime_hours}ч</span>`);
          }
          return `
            <div class="card ${e.worked ? "card-worked" : "card-off"}">
              <div class="card-top">
                <span class="card-sub"><b>${formatDateRu(e.work_date)}</b></span>
                ${e.worked
                  ? `<span class="badge pill-success">+${formatMoney(e.earned)}</span>`
                  : `<span class="badge pill-danger">Не работал • 0 ${state.currency}</span>`
                }
              </div>
              ${tags.length ? `<div class="card-tags">${tags.join("")}</div>` : ""}
              ${e.description ? `<p class="work-desc">${escapeHtml(e.description)}</p>` : ""}
            </div>
          `;
        }).join("")
      : `<div class="empty-state"><p>За этот месяц нет отмеченных дней.</p></div>`;
    const advHtml = item.advances.length
      ? item.advances.map((a) => `
          <div class="card">
            <div class="card-top">
              <span class="card-sub"><b>${formatDateRu(a.advance_date)}</b>${a.comment ? ` — ${escapeHtml(a.comment)}` : ""}</span>
              <span class="badge pill-danger">−${formatMoney(a.amount)}</span>
            </div>
          </div>
        `).join("")
      : `<div class="empty-state"><p>Авансов в этом месяце не было.</p></div>`;

    document.getElementById("detailBody").innerHTML = `
      <div class="detail-summary">
        <div class="detail-stat"><div class="detail-stat-label">Начислено (${item.worked_days} дн.)</div><div class="detail-stat-val">${formatMoney(item.earned_total)}</div></div>
        <div class="detail-stat"><div class="detail-stat-label">Авансы</div><div class="detail-stat-val text-danger">${item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0)}</div></div>
        <div class="detail-stat"><div class="detail-stat-label">Баланс</div><div class="detail-stat-val ${balCls}">${formatMoney(item.balance)}</div></div>
      </div>
      <div class="section-header" style="margin-top:4px;"><span class="section-title">Дни и работы (${item.entries.length})</span></div>
      ${daysHtml}
      <div class="section-header" style="margin-top:6px;"><span class="section-title">Авансы (${item.advances.length})</span></div>
      ${advHtml}
    `;
    showModal("detailModal");
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      haptic("light");
      showToast("Скопировано в буфер обмена");
    } catch (_) {
      window.prompt("Скопируйте текст:", text);
    }
  }

  async function generateAndDeliverPdf(docDefinition, filename, caption, triggerBtn) {
    if (!window.pdfMake) {
      showToast("Библиотека PDF ещё загружается, попробуйте через пару секунд");
      return;
    }
    const origText = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "⏳ Создаём PDF...";
    }
    try {
      const pdfDoc = window.pdfMake.createPdf(docDefinition);
      const base64 = await new Promise((resolve, reject) => {
        try {
          pdfDoc.getBase64((b64) => resolve(b64));
        } catch (err) {
          reject(err);
        }
      });

      // Отправляем PDF прямо в чат с ботом в Telegram (открывается нативно на iPhone/Android/ПК!)
      if (tg && tg.initData) {
        await api("/api/report/send-pdf", {
          method: "POST",
          body: JSON.stringify({ pdf_base64: base64, filename, caption }),
        });
        haptic("medium");
        showToast("📄 PDF-отчёт отправлен вам в чат с ботом!");
      } else {
        pdfDoc.open();
        showToast("PDF-отчёт сформирован");
      }
    } catch (err) {
      showToast(err.message || "Не удалось сформировать PDF");
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText;
      }
    }
  }

  function buildFullPdfDefinition() {
    const data = state.payroll;
    if (!data || !data.items.length) return null;
    const t = data.totals;
    const monthTitle = formatMonthLabel(state.month);
    const now = new Date();
    const generatedAt = `${String(now.getDate()).padStart(2, "0")}.${String(now.getMonth() + 1).padStart(2, "0")}.${now.getFullYear()} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    const rows = [
      [
        { text: "Сотрудник", style: "th" },
        { text: "Дней", style: "th", alignment: "center" },
        { text: "Перераб.", style: "th", alignment: "center" },
        { text: "Начислено", style: "th", alignment: "right" },
        { text: "Авансы", style: "th", alignment: "right" },
        { text: "Баланс", style: "th", alignment: "right" },
      ],
    ];

    data.items.forEach((item) => {
      rows.push([
        { text: item.name + (item.position ? `\n${item.position}` : ""), style: "td" },
        { text: String(item.worked_days) + (item.off_days ? ` (вых: ${item.off_days})` : ""), style: "td", alignment: "center" },
        { text: item.overtime_hours_total > 0 ? `${item.overtime_hours_total} ч` : "—", style: "td", alignment: "center" },
        { text: formatMoney(item.earned_total), style: "td", alignment: "right" },
        { text: item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : "0 ₽", style: "td", alignment: "right", color: item.advances_total > 0 ? "#dc2626" : "#475569" },
        { text: formatMoney(item.balance), style: "tdBold", alignment: "right", color: item.balance < 0 ? "#dc2626" : "#0f766e" },
      ]);
    });

    const content = [
      { text: `Ведомость по зарплате — ${monthTitle}`, style: "h1" },
      { text: `Сформировано: ${generatedAt}`, style: "sub", margin: [0, 2, 0, 14] },
      {
        columns: [
          {
            stack: [
              { text: "Начислено за дни", style: "kpiLabel" },
              { text: formatMoney(t.earned_total), style: "kpiVal" },
            ],
          },
          {
            stack: [
              { text: "Выдано авансов", style: "kpiLabel" },
              { text: t.advances_total > 0 ? `−${formatMoney(t.advances_total)}` : formatMoney(0), style: "kpiVal", color: "#dc2626" },
            ],
          },
          {
            stack: [
              { text: "Итого баланс", style: "kpiLabel" },
              { text: formatMoney(t.balance_total), style: "kpiVal", color: t.balance_total < 0 ? "#dc2626" : "#0f766e" },
            ],
          },
        ],
        margin: [0, 0, 0, 16],
      },
      {
        table: {
          headerRows: 1,
          widths: ["*", 52, 48, 74, 72, 78],
          body: rows,
        },
        layout: "lightHorizontalLines",
      },
    ];

    if (data.guests && data.guests.length) {
      const guestRows = [
        [
          { text: "Дата", style: "th" },
          { text: "Разовый работник", style: "th" },
          { text: "Описание", style: "th" },
          { text: "Сумма", style: "th", alignment: "right" },
        ],
      ];
      data.guests.forEach((g) => {
        guestRows.push([
          { text: formatDateRu(g.work_date), style: "td" },
          { text: g.name, style: "td" },
          { text: g.description || "—", style: "td" },
          { text: formatMoney(g.daily_rate), style: "tdBold", alignment: "right" },
        ]);
      });
      content.push(
        { text: `Разовые работники за месяц (итого ${formatMoney(t.guests_total || 0)})`, style: "h2", margin: [0, 18, 0, 6] },
        { table: { headerRows: 1, widths: [64, 110, "*", 76], body: guestRows }, layout: "lightHorizontalLines" }
      );
    }

    return {
      pageSize: "A4",
      pageMargins: [32, 34, 32, 34],
      content,
      styles: {
        h1: { fontSize: 17, bold: true, color: "#0f172a" },
        h2: { fontSize: 13, bold: true, color: "#0f172a" },
        sub: { fontSize: 9, color: "#64748b" },
        kpiLabel: { fontSize: 9, color: "#64748b" },
        kpiVal: { fontSize: 14, bold: true, color: "#0f172a", margin: [0, 2, 0, 0] },
        th: { fontSize: 9, bold: true, color: "#334155", fillColor: "#f1f5f9", margin: [2, 4, 2, 4] },
        td: { fontSize: 9, color: "#1e293b", margin: [2, 4, 2, 4] },
        tdBold: { fontSize: 9, bold: true, color: "#0f172a", margin: [2, 4, 2, 4] },
      },
      defaultStyle: { font: "Roboto" },
    };
  }

  function buildEmployeePdfDefinition(item, monthOverride = null) {
    const targetMonth = monthOverride || state.month;
    const monthTitle = formatMonthLabel(targetMonth);
    const dayRows = [
      [
        { text: "Дата", style: "th" },
        { text: "Статус / часы", style: "th" },
        { text: "Выполненная работа", style: "th" },
        { text: "Начислено", style: "th", alignment: "right" },
      ],
    ];
    (item.entries || []).forEach((e) => {
      const sh = Number(e.shift_hours || item.shift_hours || 8);
      const wh = Number(e.worked_hours || sh);
      let statusStr = "Не работал";
      if (e.worked) {
        statusStr = wh < sh ? `Неполн. ${wh}/${sh}ч` : `Смена ${sh}ч`;
        if (e.overtime_hours > 0) statusStr += ` +${e.overtime_hours}ч`;
      }
      dayRows.push([
        { text: formatDateRu(e.work_date), style: "td" },
        { text: statusStr, style: "td", color: e.worked ? "#0f766e" : "#dc2626" },
        { text: e.description || "—", style: "td" },
        { text: e.worked ? formatMoney(e.earned) : "0 ₽", style: "tdBold", alignment: "right" },
      ]);
    });

    const content = [
      { text: `Расчётный лист: ${item.name}`, style: "h1" },
      { text: `${item.position ? `${item.position} • ` : ""}${monthTitle} • базовая ставка ${formatMoney(item.daily_rate)}/день`, style: "sub", margin: [0, 2, 0, 14] },
      {
        columns: [
          { stack: [{ text: `Начислено (${item.worked_days} дн.)`, style: "kpiLabel" }, { text: formatMoney(item.earned_total), style: "kpiVal" }] },
          { stack: [{ text: "Авансы", style: "kpiLabel" }, { text: item.advances_total > 0 ? `−${formatMoney(item.advances_total)}` : formatMoney(0), style: "kpiVal", color: "#dc2626" }] },
          { stack: [{ text: "Итого баланс", style: "kpiLabel" }, { text: formatMoney(item.balance), style: "kpiVal", color: item.balance < 0 ? "#dc2626" : "#0f766e" }] },
        ],
        margin: [0, 0, 0, 14],
      },
      { text: "По дням:", style: "h2", margin: [0, 0, 0, 6] },
      { table: { headerRows: 1, widths: [60, 86, "*", 72], body: dayRows }, layout: "lightHorizontalLines" },
    ];

    if (item.advances && item.advances.length) {
      const advRows = [
        [
          { text: "Дата", style: "th" },
          { text: "Комментарий", style: "th" },
          { text: "Сумма", style: "th", alignment: "right" },
        ],
      ];
      item.advances.forEach((a) => {
        advRows.push([
          { text: formatDateRu(a.advance_date), style: "td" },
          { text: a.comment || "—", style: "td" },
          { text: `−${formatMoney(a.amount)}`, style: "tdBold", alignment: "right", color: "#dc2626" },
        ]);
      });
      content.push(
        { text: "Выданные авансы:", style: "h2", margin: [0, 16, 0, 6] },
        { table: { headerRows: 1, widths: [70, "*", 80], body: advRows }, layout: "lightHorizontalLines" }
      );
    }

    return {
      pageSize: "A4",
      pageMargins: [32, 34, 32, 34],
      content,
      styles: {
        h1: { fontSize: 17, bold: true, color: "#0f172a" },
        h2: { fontSize: 12, bold: true, color: "#0f172a" },
        sub: { fontSize: 9, color: "#64748b" },
        kpiLabel: { fontSize: 9, color: "#64748b" },
        kpiVal: { fontSize: 14, bold: true, color: "#0f172a", margin: [0, 2, 0, 0] },
        th: { fontSize: 9, bold: true, color: "#334155", fillColor: "#f1f5f9", margin: [2, 4, 2, 4] },
        td: { fontSize: 9, color: "#1e293b", margin: [2, 4, 2, 4] },
        tdBold: { fontSize: 9, bold: true, color: "#0f172a", margin: [2, 4, 2, 4] },
      },
      defaultStyle: { font: "Roboto" },
    };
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
        const shiftH = Number(e.shift_hours || item.shift_hours || 8);
        const workedH = Number(e.worked_hours || shiftH);
        const partialPart = e.worked && workedH > 0 && workedH < shiftH ? `, ${workedH}/${shiftH} ч` : "";
        const otPart = e.overtime_hours > 0 ? `, перераб. ${e.overtime_hours} ч × ${formatMoney(e.overtime_rate)}` : "";
        lines.push(e.worked
          ? `• ${formatDateRu(e.work_date)} (+${formatMoney(e.earned)}${partialPart}${otPart}): ${e.description || "Рабочий день"}`
          : `• ${formatDateRu(e.work_date)} (не работал, 0 ${state.currency})${e.description ? `: ${e.description}` : ""}`);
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
      lines.push(`${icon} ${item.name}: баланс ${formatMoney(item.balance)} (раб. дн.: ${item.worked_days}, начислено ${formatMoney(item.earned_total)}, авансы ${formatMoney(item.advances_total)})`);
    });
    lines.push("", `Начислено всего: ${formatMoney(t.earned_total)}`, `Авансы всего: ${formatMoney(t.advances_total)}`, `Итого баланс: ${formatMoney(t.balance_total)}`);
    if (state.payroll.guests && state.payroll.guests.length) {
      lines.push("", `Разовые работники (${state.payroll.guests.length}): ${formatMoney(t.guests_total || 0)}`);
      state.payroll.guests.forEach((g) => {
        lines.push(`• ${formatDateRu(g.work_date)} ${g.name} — ${formatMoney(g.daily_rate)}${g.description ? ` (${g.description})` : ""}`);
      });
    }
    return lines.join("\n");
  }

  // ---------- Events ----------

  function switchTab(tabName) {
    state.tab = tabName;
    document.querySelectorAll(".tab-panel").forEach((el) => el.classList.remove("active"));
    document.getElementById(`tab-${tabName}`).classList.add("active");
    document.querySelectorAll(".nav-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tabName));

    const addBtn = document.getElementById("primaryAddBtn");
    const dayBar = document.getElementById("dayBar");
    const monthBar = document.getElementById("monthBar");

    if (tabName === "day") {
      addBtn.classList.remove("hidden");
      addBtn.textContent = "+ Аванс";
      dayBar.classList.remove("hidden");
      monthBar.classList.add("hidden");
    } else if (tabName === "payroll" || tabName === "advances") {
      addBtn.classList.remove("hidden");
      addBtn.textContent = "+ Аванс";
      dayBar.classList.add("hidden");
      monthBar.classList.remove("hidden");
    } else if (tabName === "employees") {
      addBtn.classList.remove("hidden");
      addBtn.textContent = "+ Сотрудник";
      dayBar.classList.add("hidden");
      monthBar.classList.add("hidden");
    } else {
      addBtn.classList.add("hidden");
      dayBar.classList.add("hidden");
      monthBar.classList.add("hidden");
    }
  }

  function bindEvents() {
    // Кнопка возврата в чат с ботом для авторизации
    document.getElementById("closeToChatBtn").addEventListener("click", () => {
      if (tg && typeof tg.close === "function") {
        tg.close();
      } else {
        showToast("Перейдите в чат с ботом и отправьте /start");
      }
    });

    // App navigation & controls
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
      state.selectedDate = shiftDate(state.selectedDate, -1);
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("nextDayBtn").addEventListener("click", async () => {
      state.selectedDate = shiftDate(state.selectedDate, 1);
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("todayBtn").addEventListener("click", async () => {
      state.selectedDate = todayStr();
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("dayLabelBtn").addEventListener("click", () => {
      const p = document.getElementById("dayPickerInput");
      if (p && typeof p.showPicker === "function") {
        try { p.showPicker(); } catch (_) {}
      }
    });

    document.getElementById("dayPickerInput").addEventListener("change", async (e) => {
      if (!e.target.value) return;
      state.selectedDate = e.target.value;
      state.month = state.selectedDate.slice(0, 7);
      await Promise.all([loadDaySheet(), loadPayroll(), loadAdvances()]);
    });

    document.getElementById("prevMonthBtn").addEventListener("click", async () => {
      state.month = shiftMonth(state.month, -1);
      await Promise.all([loadPayroll(), loadAdvances()]);
    });

    document.getElementById("nextMonthBtn").addEventListener("click", async () => {
      state.month = shiftMonth(state.month, 1);
      await Promise.all([loadPayroll(), loadAdvances()]);
    });

    document.getElementById("copyAllReportBtn").addEventListener("click", async (e) => {
      const def = buildFullPdfDefinition();
      if (!def) {
        showToast("Нет данных для отчёта");
        return;
      }
      await generateAndDeliverPdf(
        def,
        `vedomost_${state.month}.pdf`,
        `📄 Ведомость по зарплате за ${formatMonthLabel(state.month)}`,
        e.currentTarget
      );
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
    document.getElementById("dayWorkedHours").addEventListener("input", recalcRateFromHours);
    document.getElementById("halfDayBtn").addEventListener("click", () => {
      document.getElementById("dayWorkedHours").value = String((state.dayModalShiftHours || 8) / 2);
      recalcRateFromHours();
    });
    document.getElementById("fullDayBtn").addEventListener("click", () => {
      document.getElementById("dayWorkedHours").value = String(state.dayModalShiftHours || 8);
      recalcRateFromHours();
    });
    ["dayEntryRate", "dayOvertimeHours", "dayOvertimeRate"].forEach((id) => {
      document.getElementById(id).addEventListener("input", updateDayCalcPreview);
    });

    // Автоочистка "0" при фокусе на любом числовом поле, чтобы сразу писать сумму/часы
    document.querySelectorAll('input[inputmode="decimal"]').forEach((input) => {
      input.addEventListener("focus", () => {
        const val = input.value.trim();
        if (val === "0" || val === "0.0" || val === "0,0") {
          input.value = "";
        } else if (val !== "") {
          setTimeout(() => {
            try { input.select(); } catch (_) {}
          }, 0);
        }
      });
    });

    // Day entry form
    document.getElementById("dayEntryForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn.disabled) return;
      const rateVal = state.dayModalWorked ? parseAmount(document.getElementById("dayEntryRate").value) : 0;
      const workedHRaw = document.getElementById("dayWorkedHours").value.trim();
      const workedHVal = state.dayModalWorked && workedHRaw !== "" ? parseAmount(workedHRaw) : (state.dayModalShiftHours || 8);
      const otHoursRaw = document.getElementById("dayOvertimeHours").value.trim();
      const otRateRaw = document.getElementById("dayOvertimeRate").value.trim();
      const otHours = state.dayModalWorked && otHoursRaw !== "" ? parseAmount(otHoursRaw) : 0;
      const otRate = state.dayModalWorked && otRateRaw !== "" ? parseAmount(otRateRaw) : 0;

      if (state.dayModalWorked && (Number.isNaN(rateVal) || rateVal < 0)) {
        showToast("Введите корректную сумму ставки (например, 5000)");
        return;
      }
      if (state.dayModalWorked && (Number.isNaN(workedHVal) || workedHVal < 0)) {
        showToast("Проверьте количество отработанных часов");
        return;
      }
      if (state.dayModalWorked && (Number.isNaN(otHours) || otHours < 0 || Number.isNaN(otRate) || otRate < 0)) {
        showToast("Проверьте часы и ставку переработки");
        return;
      }
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Сохраняем...";
      try {
        await api("/api/day", {
          method: "PUT",
          body: JSON.stringify({
            employee_id: Number(document.getElementById("dayEntryEmpId").value),
            work_date: document.getElementById("dayEntryDate").value,
            worked: state.dayModalWorked,
            daily_rate: rateVal,
            worked_hours: workedHVal,
            overtime_hours: otHours,
            overtime_rate: otRate,
            description: document.getElementById("dayEntryDesc").value.trim(),
          }),
        });
        haptic("medium");
        showToast(state.dayModalWorked ? "Рабочий день сохранён" : "Нерабочий день отмечен");
        closeModal("dayEntryModal");
        const tasks = [loadDaySheet(), loadPayroll()];
        if (!document.getElementById("empCalModal").classList.contains("hidden")) {
          tasks.push(loadEmployeeCalendar());
        }
        await Promise.all(tasks);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    document.getElementById("dayEntryClearBtn").addEventListener("click", async () => {
      const empId = document.getElementById("dayEntryEmpId").value;
      const d = document.getElementById("dayEntryDate").value;
      try {
        await api(`/api/day?employee_id=${encodeURIComponent(empId)}&date=${encodeURIComponent(d)}`, { method: "DELETE" });
        showToast("Отметка дня снята");
        closeModal("dayEntryModal");
        const tasks = [loadDaySheet(), loadPayroll()];
        if (!document.getElementById("empCalModal").classList.contains("hidden")) {
          tasks.push(loadEmployeeCalendar());
        }
        await Promise.all(tasks);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Employee form
    document.getElementById("employeeForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn.disabled) return;
      const empName = document.getElementById("empNameInput").value.trim();
      const empRate = parseAmount(document.getElementById("empRateInput").value);
      const empShiftRaw = document.getElementById("empShiftHoursInput").value.trim();
      const empShiftHours = empShiftRaw !== "" ? parseAmount(empShiftRaw) : 8;
      const empOtRaw = document.getElementById("empOvertimeRateInput").value.trim();
      const empOtRate = empOtRaw !== "" ? parseAmount(empOtRaw) : 0;
      if (!empName) {
        showToast("Укажите имя сотрудника");
        return;
      }
      if (Number.isNaN(empRate) || empRate < 0 || Number.isNaN(empOtRate) || empOtRate < 0) {
        showToast("Введите корректную ставку (например, 5000)");
        return;
      }
      if (Number.isNaN(empShiftHours) || empShiftHours <= 0) {
        showToast("Укажите количество часов в полном рабочем дне (например, 8)");
        return;
      }
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Сохраняем...";
      const id = document.getElementById("empIdInput").value;
      const payload = {
        name: empName,
        position: document.getElementById("empPositionInput").value.trim(),
        daily_rate: empRate,
        shift_hours: empShiftHours,
        overtime_rate: empOtRate,
        note: document.getElementById("empNoteInput").value.trim(),
      };
      try {
        if (id) {
          await api(`/api/employees/${id}`, { method: "PUT", body: JSON.stringify(payload) });
          showToast("Сотрудник обновлён");
        } else {
          await api("/api/employees", { method: "POST", body: JSON.stringify(payload) });
          showToast("Сотрудник добавлен");
        }
        haptic("medium");
        closeModal("employeeModal");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    document.getElementById("empDeleteBtn").addEventListener("click", async () => {
      const id = document.getElementById("empIdInput").value;
      const name = document.getElementById("empNameInput").value.trim() || "сотрудника";
      if (!id) return;
      const ok = await confirmDialog(`Удалить «${name}» безвозвратно вместе со всеми его отметками и авансами?`);
      if (!ok) return;
      try {
        await api(`/api/employees/${id}`, { method: "DELETE" });
        haptic("medium");
        showToast("Сотрудник удалён");
        closeModal("employeeModal");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    });

    // Advance form
    document.getElementById("advanceForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn.disabled) return;
      const advAmount = parseAmount(document.getElementById("advAmountInput").value);
      if (Number.isNaN(advAmount) || advAmount <= 0) {
        showToast("Введите сумму аванса больше 0 (например, 25000)");
        return;
      }
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Сохраняем...";
      const id = document.getElementById("advIdInput").value;
      const payload = {
        employee_id: Number(document.getElementById("advEmployeeInput").value),
        advance_date: document.getElementById("advDateInput").value,
        amount: advAmount,
        comment: document.getElementById("advCommentInput").value.trim(),
      };
      try {
        if (id) {
          await api(`/api/advances/${id}`, { method: "PUT", body: JSON.stringify(payload) });
          showToast("Аванс обновлён");
        } else {
          await api("/api/advances", { method: "POST", body: JSON.stringify(payload) });
          showToast("Аванс записан");
        }
        haptic("medium");
        closeModal("advanceModal");
        const tasks = [loadAdvances(), loadPayroll()];
        if (!document.getElementById("empCalModal").classList.contains("hidden")) {
          tasks.push(loadEmployeeCalendar());
        }
        await Promise.all(tasks);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    document.getElementById("advDeleteBtn").addEventListener("click", async () => {
      const id = document.getElementById("advIdInput").value;
      if (!id) return;
      try {
        await api(`/api/advances/${id}`, { method: "DELETE" });
        showToast("Аванс удалён");
        closeModal("advanceModal");
        const tasks = [loadAdvances(), loadPayroll()];
        if (!document.getElementById("empCalModal").classList.contains("hidden")) {
          tasks.push(loadEmployeeCalendar());
        }
        await Promise.all(tasks);
      } catch (err) {
        showToast(err.message);
      }
    });

    // Detail modal
    document.getElementById("detailCalBtn").addEventListener("click", () => {
      const empId = state.detailItem ? state.detailItem.employee_id : null;
      closeModal("detailModal");
      if (empId) openEmployeeCalendar(empId, state.month);
    });
    document.getElementById("detailCopyBtn").addEventListener("click", async (e) => {
      if (!state.detailItem) return;
      const def = buildEmployeePdfDefinition(state.detailItem);
      await generateAndDeliverPdf(
        def,
        `raschet_${state.detailItem.employee_id}_${state.month}.pdf`,
        `📄 Расчётный лист: ${state.detailItem.name} (${formatMonthLabel(state.month)})`,
        e.currentTarget
      );
    });
    document.getElementById("detailAddAdvBtn").addEventListener("click", () => {
      const empId = state.detailItem ? state.detailItem.employee_id : null;
      closeModal("detailModal");
      openAdvanceModal(null, empId);
    });

    // Employee Month Calendar controls
    document.getElementById("calModeQuickBtn").addEventListener("click", () => setCalMode("quick"));
    document.getElementById("calModeEditBtn").addEventListener("click", () => setCalMode("edit"));
    document.getElementById("calModeAdvBtn").addEventListener("click", () => setCalMode("advance"));
    document.getElementById("empCalPrevMonth").addEventListener("click", async () => {
      haptic("light");
      state.empCal.month = shiftMonth(state.empCal.month, -1);
      await loadEmployeeCalendar();
    });
    document.getElementById("empCalNextMonth").addEventListener("click", async () => {
      haptic("light");
      state.empCal.month = shiftMonth(state.empCal.month, 1);
      await loadEmployeeCalendar();
    });
    document.getElementById("empCalPdfBtn").addEventListener("click", async (e) => {
      const d = state.empCal.data;
      if (!d || !d.employee) {
        showToast("Нет данных для отчёта");
        return;
      }
      const emp = d.employee;
      const s = d.summary || {};
      const itemLike = {
        employee_id: emp.id,
        name: emp.name,
        position: emp.position,
        daily_rate: emp.daily_rate,
        shift_hours: emp.shift_hours || 8,
        worked_days: s.worked_days || 0,
        earned_total: s.earned_total || 0,
        advances_total: s.advances_total || 0,
        balance: s.balance || 0,
        entries: (d.entries || []).slice().reverse(),
        advances: d.advances || [],
      };
      const def = buildEmployeePdfDefinition(itemLike, d.month);
      await generateAndDeliverPdf(
        def,
        `raschet_${emp.id}_${d.month}.pdf`,
        `📄 Расчётный лист: ${emp.name} (${formatMonthLabel(d.month)})`,
        e.currentTarget
      );
    });

    // Viewer month navigation
    document.getElementById("viewerPrevMonth").addEventListener("click", async () => {
      haptic("light");
      state.viewerMonth = shiftMonth(state.viewerMonth, -1);
      await loadViewerCalendar();
    });
    document.getElementById("viewerNextMonth").addEventListener("click", async () => {
      haptic("light");
      state.viewerMonth = shiftMonth(state.viewerMonth, 1);
      await loadViewerCalendar();
    });

    // Admin panel events
    const roleSelect = document.getElementById("accessRoleInput");
    const empField = document.getElementById("accessEmployeeField");
    const syncRoleField = () => {
      empField.classList.toggle("hidden", roleSelect.value !== "viewer");
    };
    roleSelect.addEventListener("change", syncRoleField);
    syncRoleField();

    document.getElementById("addAccessForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn.disabled) return;
      const role = document.getElementById("accessRoleInput").value;
      const empIdVal = document.getElementById("accessEmployeeInput").value;
      if (role === "viewer" && !empIdVal) {
        showToast("Выберите сотрудника для просмотра");
        return;
      }
      btn.disabled = true;
      try {
        await api("/api/admin/users", {
          method: "POST",
          body: JSON.stringify({
            identifier: document.getElementById("accessIdentifierInput").value.trim(),
            label: document.getElementById("accessLabelInput").value.trim(),
            role,
            employee_id: role === "viewer" ? Number(empIdVal) : null,
          }),
        });
        document.getElementById("accessIdentifierInput").value = "";
        document.getElementById("accessLabelInput").value = "";
        haptic("medium");
        showToast("Доступ выдан! Пользователь сможет войти по коду в чате.");
        await loadAllowedUsers();
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("addGuestBtn").addEventListener("click", () => {
      haptic("light");
      openGuestModal();
    });

    document.getElementById("guestForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      if (btn.disabled) return;
      const gName = document.getElementById("guestNameInput").value.trim();
      const gRate = parseAmount(document.getElementById("guestRateInput").value);
      if (!gName) {
        showToast("Укажите имя разового работника");
        return;
      }
      if (Number.isNaN(gRate) || gRate < 0) {
        showToast("Введите корректную ставку (например, 4000)");
        return;
      }
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Сохраняем...";
      const id = document.getElementById("guestIdInput").value;
      const payload = {
        work_date: document.getElementById("guestDateInput").value,
        name: gName,
        daily_rate: gRate,
        description: document.getElementById("guestDescInput").value.trim(),
        is_paid: document.getElementById("guestPaidInput").checked,
      };
      try {
        if (id) {
          await api(`/api/guests/${id}`, { method: "PUT", body: JSON.stringify(payload) });
          showToast("Запись обновлена");
        } else {
          await api("/api/guests", { method: "POST", body: JSON.stringify(payload) });
          showToast("Разовый работник добавлен на день");
        }
        haptic("medium");
        closeModal("guestModal");
        await Promise.all([loadDaySheet(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = origText;
      }
    });

    document.getElementById("guestDeleteBtn").addEventListener("click", async () => {
      const id = document.getElementById("guestIdInput").value;
      if (!id) return;
      try {
        await api(`/api/guests/${id}`, { method: "DELETE" });
        haptic("medium");
        showToast("Запись удалена");
        closeModal("guestModal");
        await Promise.all([loadDaySheet(), loadPayroll()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("migrateCloudBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (!tg || !tg.CloudStorage) {
        showToast("Облако Telegram доступно только внутри Telegram");
        return;
      }
      btn.disabled = true;
      btn.textContent = "Читаем данные из облака Telegram...";
      try {
        const cloudGet = (k) => new Promise((res, rej) => {
          tg.CloudStorage.getItem(k, (err, val) => (err ? rej(err) : res(val || "")));
        });
        const cloudGetMany = (ks) => new Promise((res, rej) => {
          if (!ks.length) return res({});
          tg.CloudStorage.getItems(ks, (err, vals) => (err ? rej(err) : res(vals || {})));
        });
        const readCloudJson = async (baseKey, fallback) => {
          const raw = await cloudGet(baseKey);
          if (!raw) return fallback;
          try {
            const p = JSON.parse(raw);
            if (p && p.__chunked && Number.isInteger(p.n)) {
              const keys = [];
              for (let i = 0; i < p.n; i++) keys.push(`${baseKey}_${i}`);
              const map = await cloudGetMany(keys);
              return JSON.parse(keys.map((k) => map[k] || "").join(""));
            }
            return p;
          } catch (_) {
            return fallback;
          }
        };

        const employees = await readCloudJson("zp_employees", []);
        const payouts = await readCloudJson("zp_payouts", {});
        const months = await readCloudJson("zp_months", []);
        const daysByMonth = {};
        const advancesByMonth = {};
        for (const m of months) {
          const suf = m.replace("-", "_");
          daysByMonth[m] = await readCloudJson(`zp_days_${suf}`, {});
          advancesByMonth[m] = await readCloudJson(`zp_adv_${suf}`, []);
        }

        const res = await api("/api/admin/import-cloud", {
          method: "POST",
          body: JSON.stringify({ employees, payouts, daysByMonth, advancesByMonth }),
        });
        haptic("medium");
        showToast(`Перенесено: сотрудников ${res.employees}, дней ${res.days}, авансов ${res.advances}`);
        await refreshAll();
      } catch (err) {
        showToast(err.message || "Ошибка переноса данных");
      } finally {
        btn.disabled = false;
        btn.textContent = "📥 Перенести данные из старой версии";
      }
    });

    document.getElementById("setupWebhookBtn").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const statusEl = document.getElementById("webhookStatus");
      btn.disabled = true;
      statusEl.classList.add("hidden");
      try {
        const res = await api("/api/admin/setup-webhook", { method: "POST" });
        const whOk = res.webhook && res.webhook.ok;
        const menuOk = res.menu_button && res.menu_button.ok;
        if (whOk && menuOk) {
          haptic("medium");
          showToast("Бот и кнопка меню успешно подключены!");
          statusEl.textContent = "✅ Бот и кнопка меню подключены (" + res.url + ")";
          statusEl.className = "card-sub text-success";
        } else {
          const whErr = res.webhook && !res.webhook.ok ? (res.webhook.description || JSON.stringify(res.webhook)) : "OK";
          const menuErr = res.menu_button && !res.menu_button.ok ? (res.menu_button.description || JSON.stringify(res.menu_button)) : "OK";
          statusEl.textContent = `Webhook: ${whErr} | Menu: ${menuErr}`;
          statusEl.className = "card-sub text-danger";
          showToast("Ошибка настройки — подробности под кнопкой");
        }
      } catch (err) {
        statusEl.textContent = "Ошибка: " + err.message;
        statusEl.className = "card-sub text-danger";
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  }

  bindEvents();
  checkAuthAndBoot();
})();
