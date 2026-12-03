/* PG Manager V2 — OD-2 Deliverable D tests: V1 backup validation (pure JS).
   Covers the spec criteria that run without a browser or database:
     * a representative V1 backup validates clean (per-collection counts)
     * malformed records are named with collection, id and reason
     * a failing record flips ok=false, so the client blocks the import
   The SQL-side happy path / atomicity / idempotence cases live in
   test/sql/import*.sql (run against a real Postgres when available).
   Run: npm test */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const imp = (await import(path.join(ROOT, "import.js"))).default;
assert.ok(imp && imp.validateV1Backup, "import.js must export its surface to Node");
const { parseV1BackupText, validateV1Backup, renderImportReport, IMPORT_CONSTRAINTS } = imp;

/* A representative V1 backup: settings plus a handful of records exercising
   every mapping the importer performs (string ids, V1 enum `left`, etc.). */
function goodBackup() {
  return {
    version: 1,
    settings: { pgName: "Test PG", upiId: "owner@upi", elecRate: 12 },
    properties: [{ id: "p1", name: "Sunrise PG", address: "12 Main Rd" }],
    rooms: [{ id: "r1", propId: "p1", name: "101", rent: 6000 }],
    beds: [{ id: "b1", roomId: "r1", label: "A", status: "vacant", rent: 6000 }],
    tenants: [
      { id: "t1", name: "Asha", phone: "9876543210", bedId: "b1", status: "active", joinedOn: "2025-06-01", aadhaarStatus: "pending", policeStatus: "pending" },
      { id: "t2", name: "Old Tenant", status: "left", leftOn: "2025-09-30" }, // V1 enum, no bed
    ],
    bookings: [{ id: "q1", name: "Walk-in Ravi", type: "enquiry", status: "contacted", propId: "p1" }],
    agreements: [{ id: "a1", tenantId: "t1", startDate: "2025-06-01", rent: 6000, deposit: 6000 }],
    rent: [{ id: "m1", tenantId: "t1", month: "2025-09", due: 6000, paidAmount: 6000, status: "paid", waiverStatus: "none", dueDate: "2025-09-05", paidOn: "2025-09-03" }],
    receipts: [{ id: "rc1", no: "R-001", tenantId: "t1", rentId: "m1", amount: 6000, paidOn: "2025-09-03" }],
    readings: [{ id: "rd1", roomId: "r1", month: "2025-09", prev: 100, curr: 150, rate: 12 }],
    mealsMenu: [{ id: "mm1", day: "Mon", breakfast: "Poha", lunch: "Rice", dinner: "Roti" }],
    mealBookings: [],
    mealPasses: [],
    complaints: [{ id: "c1", title: "Tap leak", priority: "low", status: "resolved", openedOn: "2025-07-02", tenantId: "t1", propId: "p1" }],
    staff: [{ id: "s1", name: "Cook", salary: 9000, joinedOn: "2025-05-01", active: true }],
    attendance: [{ id: "at1", staffId: "s1", date: "2025-09-02", status: "present" }],
    payrolls: [{ id: "pr1", staffId: "s1", month: "2025-09", amount: 9000, paidOn: "2025-10-01" }],
    expenses: [{ id: "e1", amount: 500, category: "Groceries", date: "2025-09-10" }],
    audit: [{ seq: 1, entity: "tenants", action: "create", summary: "old history", at: "2025-06-01T05:00:00Z", actor: "legacy" }],
  };
}

test("parse: a valid V1 blob parses", () => {
  const r = parseV1BackupText(JSON.stringify(goodBackup()));
  assert.equal(r.ok, true);
  assert.equal(r.backup.version, 1);
});

test("parse: non-JSON and wrong-version files fail with readable copy", () => {
  assert.equal(parseV1BackupText("{oops").ok, false);
  const v2 = parseV1BackupText(JSON.stringify({ version: 2 }));
  assert.equal(v2.ok, false);
  assert.match(v2.error, /V1 backup/);
});

test("validate: a representative V1 backup validates clean", () => {
  const rep = validateV1Backup(goodBackup());
  assert.equal(rep.ok, true, "expected clean: " + JSON.stringify(rep.errors));
  assert.equal(rep.counts.properties, 1);
  assert.equal(rep.counts.tenants, 2);
  assert.equal(rep.counts.receipts, 1);
  assert.equal(rep.total, 16); // every record except audit
});

test("validate: V1 enum `left` maps to checked_out, no false error", () => {
  const b = goodBackup();
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, true); // `left` alone must not fail — remap is applied
  assert.ok(IMPORT_CONSTRAINTS.tenants.remaps.status.left === "checked_out");
});

test("validate: a bad enum is named with collection, id and field", () => {
  const b = goodBackup();
  b.beds[0].status = "broken";
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  const e = rep.errors.find((x) => x.collection === "beds" && x.field === "status");
  assert.ok(e, "beds.status error missing");
  assert.equal(e.id, "b1");
  assert.match(e.reason, /broken/);
});

test("validate: a dangling foreign key blocks the import", () => {
  const b = goodBackup();
  b.tenants[0].bedId = "b_ghost";
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  const e = rep.errors.find((x) => x.collection === "tenants" && x.field === "bedId");
  assert.ok(e, "bedId FK error missing");
  assert.match(e.reason, /does not exist/);
});

test("validate: a missing required field blocks the import", () => {
  const b = goodBackup();
  delete b.properties[0].name;
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  const e = rep.errors.find((x) => x.collection === "properties" && x.field === "name");
  assert.ok(e, "name required error missing");
});

test("validate: a negative amount violates the CHECK range", () => {
  const b = goodBackup();
  b.expenses[0].amount = -5;
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.collection === "expenses" && x.field === "amount"));
});

test("validate: a reading below the previous reading violates the CHECK", () => {
  const b = goodBackup();
  b.readings[0].curr = 50;
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.collection === "readings" && x.field === "curr"));
});

test("validate: duplicate in-backup uniqueness is caught (rent tenant+month, receipt no)", () => {
  const b = goodBackup();
  b.rent.push(Object.assign({}, b.rent[0]));
  let rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.collection === "rent" && x.reason.includes("duplicate")));

  const b2 = goodBackup();
  b2.receipts.push(Object.assign({}, b2.receipts[0], { id: "rc2" }));
  rep = validateV1Backup(b2);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.collection === "receipts" && x.field === "no"));
});

test("validate: two active tenants on one bed is caught", () => {
  const b = goodBackup();
  b.tenants.push({ id: "t3", name: "Second Person", status: "active", bedId: "b1" });
  const rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.field === "bedId" && /same bed/.test(x.reason)));
});

test("validate: a non-object record and a non-string id are caught", () => {
  const b = goodBackup();
  b.expenses.push("not an object");
  let rep = validateV1Backup(b);
  assert.equal(rep.ok, false);

  const b2 = goodBackup();
  b2.properties[0].id = 42;
  rep = validateV1Backup(b2);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.field === "id"));
});

test("validate: a malformed month or date is caught", () => {
  const b = goodBackup();
  b.rent[0].month = "2025/09";
  let rep = validateV1Backup(b);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.field === "month"));

  const b2 = goodBackup();
  b2.tenants[0].joinedOn = "June 1";
  rep = validateV1Backup(b2);
  assert.equal(rep.ok, false);
  assert.ok(rep.errors.some((x) => x.field === "joinedOn"));
});

test("report: valid backup renders a ready message; invalid names the records", () => {
  const okHtml = renderImportReport(validateV1Backup(goodBackup()));
  assert.match(okHtml, /ready to import/);

  const b = goodBackup();
  b.beds[0].status = "broken";
  const badHtml = renderImportReport(validateV1Backup(b));
  assert.match(badHtml, /beds/);
  assert.match(badHtml, /b1/);
  assert.match(badHtml, /nothing will be written/);
  assert.ok(!/<script/.test(badHtml), "report output must be escaped");
});
