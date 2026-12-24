/**
 * Хранилище данных для Telegram Mini App без сервера:
 * - Внутри Telegram: Telegram.WebApp.CloudStorage (облако Telegram, синхронизируется между телефоном и ПК)
 * - В обычном браузере: localStorage (для локальной проверки)
 *
 * Автоматически разбивает большие значения на чанки <= 3200 байт UTF-8,
 * чтобы никогда не превысить лимит Telegram CloudStorage (4096 байт на ключ).
 */
(() => {
  const MAX_CHUNK_BYTES = 3200;
  const PREFIX = "zp_";

  const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
  const hasTgCloud = Boolean(
    tg &&
      tg.CloudStorage &&
      typeof tg.CloudStorage.getItem === "function" &&
      typeof tg.initData === "string" &&
      tg.initData.length > 0
  );

  // ---------- Low-level KV adapter ----------

  const kv = {
    mode: hasTgCloud ? "telegram_cloud" : "local_storage",

    getItem(key) {
      if (hasTgCloud) {
        return new Promise((resolve, reject) => {
          tg.CloudStorage.getItem(key, (err, val) => {
            if (err) reject(new Error(String(err)));
            else resolve(val || "");
          });
        });
      }
      return Promise.resolve(localStorage.getItem(key) || "");
    },

    getItems(keys) {
      if (!keys.length) return Promise.resolve({});
      if (hasTgCloud) {
        return new Promise((resolve, reject) => {
          tg.CloudStorage.getItems(keys, (err, vals) => {
            if (err) reject(new Error(String(err)));
            else resolve(vals || {});
          });
        });
      }
      const out = {};
      keys.forEach((k) => {
        out[k] = localStorage.getItem(k) || "";
      });
      return Promise.resolve(out);
    },

    setItem(key, value) {
      if (hasTgCloud) {
        return new Promise((resolve, reject) => {
          tg.CloudStorage.setItem(key, String(value), (err) => {
            if (err) reject(new Error(String(err)));
            else resolve();
          });
        });
      }
      localStorage.setItem(key, String(value));
      return Promise.resolve();
    },

    removeItems(keys) {
      if (!keys.length) return Promise.resolve();
      if (hasTgCloud) {
        return new Promise((resolve, reject) => {
          tg.CloudStorage.removeItems(keys, (err) => {
            if (err) reject(new Error(String(err)));
            else resolve();
          });
        });
      }
      keys.forEach((k) => localStorage.removeItem(k));
      return Promise.resolve();
    },

    getKeys() {
      if (hasTgCloud) {
        return new Promise((resolve, reject) => {
          tg.CloudStorage.getKeys((err, keys) => {
            if (err) reject(new Error(String(err)));
            else resolve(keys || []);
          });
        });
      }
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(PREFIX)) keys.push(k);
      }
      return Promise.resolve(keys);
    },
  };

  // ---------- UTF-8 safe chunking ----------

  const encoder = new TextEncoder();

  function splitUtf8Chunks(str, maxBytes = MAX_CHUNK_BYTES) {
    if (!str) return [""];
    const chunks = [];
    let current = "";
    let currentBytes = 0;
    for (const ch of str) {
      const chBytes = encoder.encode(ch).length;
      if (currentBytes + chBytes > maxBytes && current.length > 0) {
        chunks.push(current);
        current = ch;
        currentBytes = chBytes;
      } else {
        current += ch;
        currentBytes += chBytes;
      }
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  async function readJson(baseKey, fallback) {
    const raw = await kv.getItem(baseKey);
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.__chunked === true && Number.isInteger(parsed.n)) {
        const chunkKeys = [];
        for (let i = 0; i < parsed.n; i++) chunkKeys.push(`${baseKey}_${i}`);
        const map = await kv.getItems(chunkKeys);
        const joined = chunkKeys.map((k) => map[k] || "").join("");
        return JSON.parse(joined);
      }
      return parsed;
    } catch (_) {
      return fallback;
    }
  }

  async function writeJson(baseKey, obj) {
    const serialized = JSON.stringify(obj);
    const prevRaw = await kv.getItem(baseKey);
    let prevChunks = 0;
    if (prevRaw) {
      try {
        const p = JSON.parse(prevRaw);
        if (p && p.__chunked === true && Number.isInteger(p.n)) prevChunks = p.n;
      } catch (_) {}
    }

    if (encoder.encode(serialized).length <= MAX_CHUNK_BYTES) {
      await kv.setItem(baseKey, serialized);
      if (prevChunks > 0) {
        const oldKeys = [];
        for (let i = 0; i < prevChunks; i++) oldKeys.push(`${baseKey}_${i}`);
        await kv.removeItems(oldKeys);
      }
      return;
    }

    const chunks = splitUtf8Chunks(serialized, MAX_CHUNK_BYTES);
    for (let i = 0; i < chunks.length; i++) {
      await kv.setItem(`${baseKey}_${i}`, chunks[i]);
    }
    await kv.setItem(baseKey, JSON.stringify({ __chunked: true, n: chunks.length }));
    if (prevChunks > chunks.length) {
      const stale = [];
      for (let i = chunks.length; i < prevChunks; i++) stale.push(`${baseKey}_${i}`);
      await kv.removeItems(stale);
    }
  }

  // ---------- Domain Store ----------

  function monthKeySuffix(monthStr) {
    return monthStr.replace("-", "_");
  }

  function round2(n) {
    return Math.round(Number(n || 0) * 100) / 100;
  }

  class PayrollStore {
    constructor() {
      this.mode = kv.mode;
      this.meta = { currency: "₽", nextId: 1 };
      this.employees = [];
      this.payouts = {}; // key: `${empId}_${YYYY-MM}`
      this.monthsIndex = []; // ["2026-12", ...]
      this.daysByMonth = {}; // month -> { `${empId}_${YYYY-MM-DD}`: entry }
      this.advancesByMonth = {}; // month -> [advance, ...]
      this.loadedMonths = new Set();
    }

    async init() {
      this.meta = await readJson(`${PREFIX}meta`, { currency: "₽", nextId: 1 });
      this.employees = await readJson(`${PREFIX}employees`, []);
      this.payouts = await readJson(`${PREFIX}payouts`, {});
      this.monthsIndex = await readJson(`${PREFIX}months`, []);
    }

    async _ensureMonth(monthStr) {
      if (this.loadedMonths.has(monthStr)) return;
      const suf = monthKeySuffix(monthStr);
      const [days, advs] = await Promise.all([
        readJson(`${PREFIX}days_${suf}`, {}),
        readJson(`${PREFIX}adv_${suf}`, []),
      ]);
      this.daysByMonth[monthStr] = days || {};
      this.advancesByMonth[monthStr] = Array.isArray(advs) ? advs : [];
      this.loadedMonths.add(monthStr);
    }

    async _ensureAllMonths() {
      await Promise.all(this.monthsIndex.map((m) => this._ensureMonth(m)));
    }

    async _registerMonth(monthStr) {
      if (!this.monthsIndex.includes(monthStr)) {
        this.monthsIndex.push(monthStr);
        this.monthsIndex.sort();
        await writeJson(`${PREFIX}months`, this.monthsIndex);
      }
    }

    async _nextId() {
      const id = this.meta.nextId || 1;
      this.meta.nextId = id + 1;
      await writeJson(`${PREFIX}meta`, this.meta);
      return id;
    }

    getConfig() {
      const user = tg && tg.initDataUnsafe && tg.initDataUnsafe.user ? tg.initDataUnsafe.user : {};
      return {
        currency: this.meta.currency || "₽",
        storage_mode: this.mode,
        user,
      };
    }

    // ---------- Employees ----------

    listEmployees(includeArchived = false) {
      const list = includeArchived
        ? [...this.employees]
        : this.employees.filter((e) => e.is_active);
      return list.sort((a, b) => {
        if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
        return a.name.localeCompare(b.name, "ru", { sensitivity: "base" });
      });
    }

    getEmployee(id) {
      return this.employees.find((e) => e.id === Number(id)) || null;
    }

    async createEmployee({ name, position = "", daily_rate = 0, note = "" }) {
      const cleanName = String(name || "").trim();
      if (!cleanName) throw new Error("Укажите имя сотрудника.");
      const rate = round2(daily_rate);
      if (rate < 0) throw new Error("Дневная ставка не может быть отрицательной.");
      const emp = {
        id: await this._nextId(),
        name: cleanName,
        position: String(position || "").trim(),
        daily_rate: rate,
        note: String(note || "").trim(),
        is_active: true,
        created_at: new Date().toISOString(),
      };
      this.employees.push(emp);
      await writeJson(`${PREFIX}employees`, this.employees);
      return emp;
    }

    async updateEmployee(id, patch) {
      const emp = this.getEmployee(id);
      if (!emp) throw new Error("Сотрудник не найден.");
      if (patch.name !== undefined) {
        const n = String(patch.name).trim();
        if (!n) throw new Error("Имя не может быть пустым.");
        emp.name = n;
      }
      if (patch.position !== undefined) emp.position = String(patch.position).trim();
      if (patch.daily_rate !== undefined) {
        const r = round2(patch.daily_rate);
        if (r < 0) throw new Error("Ставка не может быть отрицательной.");
        emp.daily_rate = r;
      }
      if (patch.note !== undefined) emp.note = String(patch.note).trim();
      if (patch.is_active !== undefined) emp.is_active = Boolean(patch.is_active);
      await writeJson(`${PREFIX}employees`, this.employees);
      return emp;
    }

    async deleteEmployee(id) {
      const targetId = Number(id);
      const before = this.employees.length;
      this.employees = this.employees.filter((e) => e.id !== targetId);
      if (this.employees.length === before) return false;

      await this._ensureAllMonths();

      // Удаляем все отметки дней и авансы этого сотрудника
      for (const m of this.monthsIndex) {
        const suf = monthKeySuffix(m);
        const dayMap = this.daysByMonth[m] || {};
        let daysChanged = false;
        for (const key of Object.keys(dayMap)) {
          if (Number(dayMap[key].employee_id) === targetId) {
            delete dayMap[key];
            daysChanged = true;
          }
        }
        if (daysChanged) {
          await writeJson(`${PREFIX}days_${suf}`, dayMap);
        }

        const advs = this.advancesByMonth[m] || [];
        const nextAdvs = advs.filter((a) => Number(a.employee_id) !== targetId);
        if (nextAdvs.length !== advs.length) {
          this.advancesByMonth[m] = nextAdvs;
          await writeJson(`${PREFIX}adv_${suf}`, nextAdvs);
        }
      }

      // Удаляем отметки о выплатах этого сотрудника
      let payoutsChanged = false;
      for (const key of Object.keys(this.payouts)) {
        if (Number(this.payouts[key].employee_id) === targetId || key.startsWith(`${targetId}_`)) {
          delete this.payouts[key];
          payoutsChanged = true;
        }
      }
      if (payoutsChanged) {
        await writeJson(`${PREFIX}payouts`, this.payouts);
      }

      await writeJson(`${PREFIX}employees`, this.employees);
      return true;
    }

    // ---------- Daily Sheet ----------

    async getDaySheet(workDate) {
      const monthStr = workDate.slice(0, 7);
      await this._ensureMonth(monthStr);
      const dayMap = this.daysByMonth[monthStr] || {};

      const relevantEmps = this.employees
        .filter((e) => e.is_active || Boolean(dayMap[`${e.id}_${workDate}`]))
        .sort((a, b) => {
          if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
          return a.name.localeCompare(b.name, "ru", { sensitivity: "base" });
        });

      let worked_count = 0;
      let off_count = 0;
      let unmarked_count = 0;
      let day_total = 0;

      const items = relevantEmps.map((e) => {
        const entry = dayMap[`${e.id}_${workDate}`] || null;
        if (!entry) {
          unmarked_count++;
          return {
            employee_id: e.id,
            name: e.name,
            position: e.position,
            default_rate: e.daily_rate,
            is_active: e.is_active,
            status: "unmarked",
            worked: null,
            daily_rate: e.daily_rate,
            earned: 0,
            description: "",
          };
        }
        if (entry.worked) {
          worked_count++;
          const rate = round2(entry.daily_rate);
          day_total += rate;
          return {
            employee_id: e.id,
            name: e.name,
            position: e.position,
            default_rate: e.daily_rate,
            is_active: e.is_active,
            status: "worked",
            worked: true,
            daily_rate: rate,
            earned: rate,
            description: entry.description || "",
          };
        }
        off_count++;
        return {
          employee_id: e.id,
          name: e.name,
          position: e.position,
          default_rate: e.daily_rate,
          is_active: e.is_active,
          status: "off",
          worked: false,
          daily_rate: 0,
          earned: 0,
          description: entry.description || "",
        };
      });

      return {
        date: workDate,
        summary: {
          worked_count,
          off_count,
          unmarked_count,
          day_total: round2(day_total),
        },
        items,
      };
    }

    async upsertDailyEntry({ employee_id, work_date, worked, daily_rate = null, description = "" }) {
      const emp = this.getEmployee(employee_id);
      if (!emp) throw new Error("Сотрудник не найден.");
      const monthStr = work_date.slice(0, 7);
      await this._ensureMonth(monthStr);
      await this._registerMonth(monthStr);

      const isWorked = Boolean(worked);
      const rate = isWorked
        ? round2(daily_rate !== null && daily_rate !== "" ? daily_rate : emp.daily_rate)
        : 0;
      if (rate < 0) throw new Error("Дневная ставка не может быть отрицательной.");

      const key = `${emp.id}_${work_date}`;
      const entry = {
        employee_id: emp.id,
        work_date,
        worked: isWorked,
        daily_rate: rate,
        description: String(description || "").trim(),
      };
      this.daysByMonth[monthStr][key] = entry;
      await writeJson(`${PREFIX}days_${monthKeySuffix(monthStr)}`, this.daysByMonth[monthStr]);
      return entry;
    }

    async deleteDailyEntry(employee_id, work_date) {
      const monthStr = work_date.slice(0, 7);
      await this._ensureMonth(monthStr);
      const key = `${Number(employee_id)}_${work_date}`;
      if (this.daysByMonth[monthStr][key]) {
        delete this.daysByMonth[monthStr][key];
        await writeJson(`${PREFIX}days_${monthKeySuffix(monthStr)}`, this.daysByMonth[monthStr]);
      }
    }

    // ---------- Advances ----------

    async listAdvances(monthStr, employeeId = null) {
      await this._ensureMonth(monthStr);
      const list = (this.advancesByMonth[monthStr] || []).map((a) => {
        const emp = this.getEmployee(a.employee_id);
        return {
          ...a,
          employee_name: emp ? emp.name : "Удалённый сотрудник",
        };
      });
      const filtered = employeeId ? list.filter((a) => a.employee_id === Number(employeeId)) : list;
      return filtered.sort((a, b) => {
        if (a.advance_date !== b.advance_date) return b.advance_date.localeCompare(a.advance_date);
        return b.id - a.id;
      });
    }

    async createAdvance({ employee_id, advance_date, amount, comment = "" }) {
      const emp = this.getEmployee(employee_id);
      if (!emp) throw new Error("Сотрудник не найден.");
      const val = round2(amount);
      if (val <= 0) throw new Error("Сумма аванса должна быть больше 0.");
      const monthStr = advance_date.slice(0, 7);
      await this._ensureMonth(monthStr);
      await this._registerMonth(monthStr);

      const adv = {
        id: await this._nextId(),
        employee_id: emp.id,
        advance_date,
        amount: val,
        comment: String(comment || "").trim(),
      };
      this.advancesByMonth[monthStr].push(adv);
      await writeJson(`${PREFIX}adv_${monthKeySuffix(monthStr)}`, this.advancesByMonth[monthStr]);
      return adv;
    }

    async updateAdvance(id, { employee_id, advance_date, amount, comment = "" }) {
      await this._ensureAllMonths();
      const targetId = Number(id);
      let oldMonth = null;
      let oldIdx = -1;
      for (const m of this.monthsIndex) {
        const arr = this.advancesByMonth[m] || [];
        const idx = arr.findIndex((x) => x.id === targetId);
        if (idx !== -1) {
          oldMonth = m;
          oldIdx = idx;
          break;
        }
      }
      if (oldMonth === null) throw new Error("Аванс не найден.");

      const val = round2(amount);
      if (val <= 0) throw new Error("Сумма аванса должна быть больше 0.");

      const newMonth = advance_date.slice(0, 7);
      await this._ensureMonth(newMonth);
      await this._registerMonth(newMonth);

      const updated = {
        id: targetId,
        employee_id: Number(employee_id),
        advance_date,
        amount: val,
        comment: String(comment || "").trim(),
      };

      if (oldMonth === newMonth) {
        this.advancesByMonth[oldMonth][oldIdx] = updated;
        await writeJson(`${PREFIX}adv_${monthKeySuffix(oldMonth)}`, this.advancesByMonth[oldMonth]);
      } else {
        this.advancesByMonth[oldMonth].splice(oldIdx, 1);
        this.advancesByMonth[newMonth].push(updated);
        await Promise.all([
          writeJson(`${PREFIX}adv_${monthKeySuffix(oldMonth)}`, this.advancesByMonth[oldMonth]),
          writeJson(`${PREFIX}adv_${monthKeySuffix(newMonth)}`, this.advancesByMonth[newMonth]),
        ]);
      }
      return updated;
    }

    async deleteAdvance(id) {
      await this._ensureAllMonths();
      const targetId = Number(id);
      for (const m of this.monthsIndex) {
        const arr = this.advancesByMonth[m] || [];
        const idx = arr.findIndex((x) => x.id === targetId);
        if (idx !== -1) {
          arr.splice(idx, 1);
          await writeJson(`${PREFIX}adv_${monthKeySuffix(m)}`, arr);
          return true;
        }
      }
      return false;
    }

    // ---------- Payroll & Balance ----------

    async getPayrollSummary(monthStr) {
      await this._ensureMonth(monthStr);
      await this._ensureAllMonths();

      const dayMap = this.daysByMonth[monthStr] || {};
      const monthEntries = Object.values(dayMap);
      const monthAdvs = this.advancesByMonth[monthStr] || [];

      // Все начисления и авансы за всё время
      const allEarnedByEmp = {};
      const allAdvByEmp = {};
      for (const m of this.monthsIndex) {
        for (const e of Object.values(this.daysByMonth[m] || {})) {
          if (e.worked) {
            allEarnedByEmp[e.employee_id] = (allEarnedByEmp[e.employee_id] || 0) + Number(e.daily_rate || 0);
          }
        }
        for (const a of this.advancesByMonth[m] || []) {
          allAdvByEmp[a.employee_id] = (allAdvByEmp[a.employee_id] || 0) + Number(a.amount || 0);
        }
      }

      const relevantEmps = this.employees
        .filter((emp) => {
          if (emp.is_active) return true;
          if (monthEntries.some((e) => e.employee_id === emp.id)) return true;
          if (monthAdvs.some((a) => a.employee_id === emp.id)) return true;
          if (this.payouts[`${emp.id}_${monthStr}`]) return true;
          return false;
        })
        .sort((a, b) => {
          if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
          return a.name.localeCompare(b.name, "ru", { sensitivity: "base" });
        });

      let sumEarned = 0;
      let sumAdvances = 0;
      let sumBalance = 0;
      let sumWorkedDays = 0;
      let paidCount = 0;

      const items = relevantEmps.map((emp) => {
        const entries = monthEntries
          .filter((e) => e.employee_id === emp.id)
          .sort((a, b) => b.work_date.localeCompare(a.work_date));
        const advances = monthAdvs
          .filter((a) => a.employee_id === emp.id)
          .sort((a, b) => b.advance_date.localeCompare(a.advance_date));

        const worked_days = entries.filter((e) => e.worked).length;
        const off_days = entries.filter((e) => !e.worked).length;
        const earned_total = round2(
          entries.reduce((s, e) => s + (e.worked ? Number(e.daily_rate || 0) : 0), 0)
        );
        const advances_total = round2(
          advances.reduce((s, a) => s + Number(a.amount || 0), 0)
        );
        const balance = round2(earned_total - advances_total);
        const all_time_balance = round2(
          (allEarnedByEmp[emp.id] || 0) - (allAdvByEmp[emp.id] || 0)
        );
        const payout = this.payouts[`${emp.id}_${monthStr}`] || null;
        const is_paid = Boolean(payout);

        sumEarned += earned_total;
        sumAdvances += advances_total;
        sumBalance += balance;
        sumWorkedDays += worked_days;
        if (is_paid) paidCount++;

        return {
          employee_id: emp.id,
          name: emp.name,
          position: emp.position,
          daily_rate: emp.daily_rate,
          is_active: emp.is_active,
          worked_days,
          off_days,
          earned_total,
          advances_total,
          balance,
          all_time_balance,
          entries,
          advances,
          is_paid,
          payout,
        };
      });

      return {
        month: monthStr,
        totals: {
          employees_count: items.length,
          paid_count: paidCount,
          worked_days: sumWorkedDays,
          earned_total: round2(sumEarned),
          advances_total: round2(sumAdvances),
          balance_total: round2(sumBalance),
        },
        items,
      };
    }

    async togglePayout(employeeId, monthStr, paid) {
      const key = `${Number(employeeId)}_${monthStr}`;
      if (!paid) {
        delete this.payouts[key];
      } else {
        const now = new Date();
        const paid_at = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
        this.payouts[key] = { employee_id: Number(employeeId), month: monthStr, paid_at };
      }
      await writeJson(`${PREFIX}payouts`, this.payouts);
    }

    // ---------- Backup Export / Import ----------

    async exportBackup() {
      await this._ensureAllMonths();
      return {
        version: 1,
        exported_at: new Date().toISOString(),
        meta: this.meta,
        employees: this.employees,
        payouts: this.payouts,
        monthsIndex: this.monthsIndex,
        daysByMonth: this.daysByMonth,
        advancesByMonth: this.advancesByMonth,
      };
    }

    async importBackup(data) {
      if (!data || !Array.isArray(data.employees)) {
        throw new Error("Некорректный файл резервной копии.");
      }
      this.meta = data.meta || { currency: "₽", nextId: 1 };
      this.employees = data.employees || [];
      this.payouts = data.payouts || {};
      this.monthsIndex = Array.isArray(data.monthsIndex) ? data.monthsIndex : [];
      this.daysByMonth = data.daysByMonth || {};
      this.advancesByMonth = data.advancesByMonth || {};
      this.loadedMonths = new Set(this.monthsIndex);

      await writeJson(`${PREFIX}meta`, this.meta);
      await writeJson(`${PREFIX}employees`, this.employees);
      await writeJson(`${PREFIX}payouts`, this.payouts);
      await writeJson(`${PREFIX}months`, this.monthsIndex);
      for (const m of this.monthsIndex) {
        const suf = monthKeySuffix(m);
        await writeJson(`${PREFIX}days_${suf}`, this.daysByMonth[m] || {});
        await writeJson(`${PREFIX}adv_${suf}`, this.advancesByMonth[m] || []);
      }
    }
  }

  window.PayrollStore = PayrollStore;
})();
