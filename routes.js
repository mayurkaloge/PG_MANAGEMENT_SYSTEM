/* PG Manager V2 — D2: role → route mapping and access rules.
   Loaded by the app (window.PGM_ROUTES) and by the node tests (module.exports),
   so the tab-mapping and role-gating acceptance criteria test the exact data
   the UI ships with — not a copy of it. */
"use strict";

/* The MVP's 13 tabs (app.js TABS) and where each one lives in V2.
   Reviewed against the D2 acceptance criterion "all 13 MVP tabs reachable
   via drill-down — orphan nothing". */
const TAB_MAPPING = [
  { mvpTab: "dashboard",   mvpLabel: "Today",       v2: "Becomes the per-role dashboard itself (owner / manager / tenant)", routes: ["dash"] },
  { mvpTab: "properties",  mvpLabel: "Property",    v2: "Owner and manager drill-down", routes: ["properties"] },
  { mvpTab: "bookings",    mvpLabel: "Bookings",    v2: "Owner and manager drill-down", routes: ["bookings"] },
  { mvpTab: "tenants",     mvpLabel: "Tenants",     v2: "Owner and manager drill-down", routes: ["tenants"] },
  { mvpTab: "rent",        mvpLabel: "Rent",        v2: "Owner and manager drill-down; the tenant sees balance + receipts on their own dashboard", routes: ["rent"] },
  { mvpTab: "electricity", mvpLabel: "Electricity", v2: "Owner and manager drill-down", routes: ["electricity"] },
  { mvpTab: "meals",       mvpLabel: "Meals",       v2: "Owner and manager drill-down; the tenant books meals on their own dashboard", routes: ["meals"] },
  { mvpTab: "complaints",  mvpLabel: "Complaints",  v2: "Owner and manager drill-down; the tenant opens/tracks their own on their dashboard", routes: ["complaints"] },
  { mvpTab: "staff",       mvpLabel: "Staff",       v2: "Owner and manager drill-down", routes: ["staff"] },
  { mvpTab: "money",       mvpLabel: "P & L",       v2: "Owner-only drill-down (RLS denies managers/tenants regardless)", routes: ["money"] },
  { mvpTab: "tenantview",  mvpLabel: "Tenant view", v2: "Replaced by the real tenant role: OTP login + personal dashboard", routes: ["dash"] },
  { mvpTab: "history",     mvpLabel: "History",     v2: "Owner sees all; manager sees RLS-scoped trail", routes: ["history"] },
  { mvpTab: "settings",    mvpLabel: "Settings",    v2: "Owner-only drill-down", routes: ["settings"] },
];

/* Which role may open which route. The database's RLS policies are the real
   enforcement (boundary invariant); this map only keeps the UI honest. */
const ROUTE_ROLES = {
  dash: ["owner", "manager", "tenant"],
  camera: ["manager"],
  properties: ["owner", "manager"],
  bookings: ["owner", "manager"],
  tenants: ["owner", "manager"],
  rent: ["owner", "manager"],
  electricity: ["owner", "manager"],
  meals: ["owner", "manager"],
  complaints: ["owner", "manager"],
  staff: ["owner", "manager"],
  money: ["owner"],
  history: ["owner", "manager"],
  settings: ["owner"],
};

/* Nav bar contents per role — dashboards are single screens; everything else
   is a drill-down, not a parallel tab. The tenant stays on one screen. */
const ROLE_NAV = {
  owner: ["dash", "rent", "tenants", "properties", "bookings", "electricity", "meals", "complaints", "staff", "money", "history", "settings"],
  manager: ["dash", "camera", "rent", "tenants", "properties", "bookings", "electricity", "meals", "complaints", "staff", "history"],
  tenant: ["dash"],
};

const NAV_LABELS = {
  dash: "Dashboard", camera: "Camera", properties: "Property", bookings: "Bookings", tenants: "Tenants",
  rent: "Rent", electricity: "Electricity", meals: "Meals", complaints: "Complaints",
  staff: "Staff", money: "P & L", history: "History", settings: "Settings",
};

function canAccess(role, viewId) {
  const allowed = ROUTE_ROLES[viewId];
  return !!allowed && allowed.indexOf(role) >= 0;
}

/* Node test support without a build toolchain. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { TAB_MAPPING, ROUTE_ROLES, ROLE_NAV, NAV_LABELS, canAccess };
} else {
  window.PGM_ROUTES = { TAB_MAPPING, ROUTE_ROLES, ROLE_NAV, NAV_LABELS, canAccess };
}
