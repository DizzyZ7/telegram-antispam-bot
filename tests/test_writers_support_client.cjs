"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");

const source = readFileSync(resolve(__dirname, "../writers_submission/static/app.js"), "utf8");
const draftId = "c16a5cb9-fe58-4747-af68-dcd5c2d61905";

function harness({ workflow = false, telegram = { WebApp: { platform: "webk", version: "8.0", initData: "private-init-data" } }, hash = "" } = {}) {
  const nodes = new Map(), alerts = [], xhrs = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, {
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      setAttribute() {}, addEventListener() {}, textContent: "", disabled: false,
    });
    return nodes.get(id);
  };
  class FakeXHR {
    upload = { addEventListener() {} };
    constructor() { xhrs.push(this); }
    open() {}
    send() {}
    getResponseHeader(name) { return name === "X-Request-ID" ? "123456abcdef" : null; }
  }
  const ctx = vm.createContext({
    Headers, URLSearchParams, AbortController, XMLHttpRequest: FakeXHR, clearTimeout,
    navigator: { onLine: true },
    document: { getElementById: node, querySelectorAll: () => [] },
    window: {
      Telegram: telegram, location: { hash },
      setTimeout, clearTimeout,
      confirm: () => true, alert: (text) => alerts.push(text),
    },
    fetch: async () => new Response(JSON.stringify({ error: "database_unavailable" }), {
      status: 503, headers: { "X-Request-ID": "aabbccddeeff" },
    }),
    Response,
  });
  const dependencies = workflow
    ? `currentFields = () => ({title:"private work", work_type:"Оридж", genre:"Слэш", description:"One. Two. Three.", body_text:"private body", details:{}});
       validateReadyForm = () => true; clearEmergencyBackupIfSynced = () => {};`
    : "";
  vm.runInContext(source.replace('  document.addEventListener("DOMContentLoaded", boot);',
    dependencies + "  window.testApp = {api, state, bootstrapSession, initializeWorkspace, setLoadWorkspace: fn => { loadWorkspace = fn; }, newDraft, emergencyBackupKey, sendSupportReport, supportReportPayload, sendFileWithProgress, setEditorError, autosave, submitCurrent, validateReadyForm, setFields: fields => { currentFields = () => fields; }};"), ctx);
  return { ctx, app: ctx.window.testApp, alerts, xhrs, node };
}

test("failed save retains cause/reference through successful and failed recovery reads", async () => {
  const { ctx, app } = harness();
  app.state.bootstrapped = true;
  app.state.current = { id: draftId, version: 3, status: "DRAFT", revision: { body_text: "private text" } };
  app.state.editSequence = 4;
  app.state.savedSequence = 2;
  app.state.pendingFiles = [{ file: { name: "private-story.docx" } }];
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}`, {
    method: "PATCH", json: { body_text: "private-form-body", expected_version: 3 },
  }));
  ctx.fetch = async () => new Response(JSON.stringify({ submission: {} }));
  await app.api(`/api/writers/submissions/${draftId}`, { diagnosticRecovery: true });
  ctx.fetch = async () => new Response('{"error":"upstream_unavailable"}', { status: 502 });
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}`, { diagnosticRecovery: true }));
  const report = JSON.parse(JSON.stringify(app.supportReportPayload()));
  assert.equal(report.category, "save_failed");
  assert.equal(report.platform, "webk");
  const d = report.diagnostics;
  assert.equal(d.last_failure.operation, "save");
  assert.equal(d.last_failure.status, 503);
  assert.equal(d.last_failure.code, "database_unavailable");
  assert.equal(d.last_failure.reference, "aabbccddeeff");
  assert.equal(d.recent_requests.length, 3);
  assert.equal(d.dirty, true);
  assert.equal(d.pending_file_count, 1);
  assert.equal(d.submission_id, draftId);
  assert.equal(d.submission_version, 3);
  assert.equal(d.telegram_version, "8.0");
  assert.ok(d.last_failure.at_ms > 0);
  assert.ok(d.last_failure.elapsed_ms >= 0);
  const serialized = JSON.stringify(report);
  for (const secret of ["private text", "private-story.docx", "private-form-body"]) {
    assert.ok(!serialized.includes(secret));
  }
});

test("report categorizes actual submit failure and sends bounded history, never exception text", async () => {
  const { ctx, app, alerts } = harness();
  app.state.bootstrapped = true;
  ctx.fetch = async () => new Response(JSON.stringify({ error: "validation_error", message: "work description needs at least three sentences" }), { status: 422 });
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}/submit`, { method: "POST", json: {} }));
  ctx.fetch = async () => new Response('{"items":[]}');
  for (let i = 0; i < 12; i++) await app.api("/api/writers/submissions");
  let sent;
  ctx.fetch = async (path, options) => {
    assert.equal(path, "/api/writers/support");
    sent = JSON.parse(options.body);
    return new Response('{"status":"sent","reference":"112233aabbcc"}');
  };
  await app.sendSupportReport();
  assert.equal(sent.category, "submit_failed");
  assert.equal(sent.diagnostics.last_failure.field, "description");
  assert.equal(sent.diagnostics.last_failure.rule, "description_sentences");
  assert.equal(sent.diagnostics.recent_requests.length, 8);
  assert.ok(!JSON.stringify(sent).includes("at least three sentences"));
  assert.match(alerts[0], /112233aabbcc/);
});

test("restored session preserves its specific code and does not silently replay mutations", async () => {
  const { ctx, app } = harness();
  const calls = [];
  ctx.fetch = async (path) => {
    calls.push(path);
    return path === "/api/writers/session"
      ? new Response(null, { status: 204 })
      : new Response('{"error":"unauthorized"}', { status: 401, headers: { "X-Request-ID": "111122223333" } });
  };
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}`, { method: "PATCH", json: {} }),
    (error) => error.code === "session_restored_unconfirmed" && error.status === 401);
  assert.equal(calls.length, 2);
  assert.equal(app.supportReportPayload().diagnostics.last_failure.reference, "111122223333");
});

test("upload failures share diagnostics and keep response references", async () => {
  const { app, xhrs } = harness();
  const pending = app.sendFileWithProgress(`/api/writers/submissions/${draftId}/files`, {}, () => {}, () => {});
  xhrs[0].status = 503;
  xhrs[0].responseText = '{"error":"telegram_file_staging_unavailable"}';
  xhrs[0].onload();
  await assert.rejects(pending);
  const report = app.supportReportPayload();
  assert.equal(report.category, "other");
  assert.equal(report.diagnostics.last_failure.operation, "upload");
  assert.equal(report.diagnostics.last_failure.reference, "123456abcdef");
  assert.equal(report.diagnostics.last_failure.code, "telegram_file_staging_unavailable");
});

test("no observed failure is not falsely labeled as a failed save", () => {
  const { app } = harness();
  app.state.bootstrapped = true;
  assert.equal(app.supportReportPayload().category, "other");
  assert.equal(app.supportReportPayload().diagnostics.last_failure, null);
});

test("local validation is reported without copying the user's form or error text", () => {
  const { app } = harness();
  const message = "Нужно минимум 3 законченных предложения (с точкой, ! или ?). private-secret";
  app.setEditorError(message, new Error(message), "submit");
  const report = app.supportReportPayload();
  assert.equal(report.category, "submit_failed");
  assert.equal(report.diagnostics.last_failure.code, "client_validation_failed");
  assert.equal(report.diagnostics.last_failure.field, "description");
  assert.equal(report.diagnostics.last_failure.rule, "description_sentences");
  assert.ok(!JSON.stringify(report.diagnostics).includes("private-secret"));
});

test("invalid draft confirmation retains HTTP 200 and the originating server reference", async () => {
  const { ctx, app } = harness();
  ctx.fetch = async () => new Response('{"submission":{}}', { headers: { "X-Request-ID": "abcdefabcdef" } });
  await app.api(`/api/writers/submissions/${draftId}`, { method: "PATCH", json: {} });
  const error = new Error("private invalid draft confirmation");
  error.code = "invalid_response";
  app.setEditorError(error.message, error, "save");
  const failure = app.supportReportPayload().diagnostics.last_failure;
  assert.equal(failure.status, 200);
  assert.equal(failure.reference, "abcdefabcdef");
  assert.equal(failure.code, "invalid_response");
});

test("autosave schema failure keeps originating PATCH metadata through actual reconciliation", async () => {
  const { ctx, app } = harness({ workflow: true });
  app.state.current = { id: draftId, version: 1, status: "DRAFT", revision: { id: "revision-a" } };
  app.state.editSequence = 1;
  ctx.fetch = async (_path, options) => options.method === "PATCH"
    ? new Response('{"submission":{}}', { headers: { "X-Request-ID": "aaaa11112222" } })
    : new Response(JSON.stringify({ submission: app.state.current }), { headers: { "X-Request-ID": "bbbb11112222" } });
  assert.equal(await app.autosave({ immediate: true }), false);
  const failure = app.supportReportPayload().diagnostics.last_failure;
  assert.equal(failure.status, 200);
  assert.equal(failure.reference, "aaaa11112222");
  assert.equal(failure.operation, "save");
  assert.equal(failure.code, "invalid_response");
});

test("submit schema failure is recorded before actual status reconciliation", async () => {
  const { ctx, app } = harness({ workflow: true });
  app.state.current = { id: draftId, version: 1, status: "DRAFT" };
  ctx.fetch = async (_path, options) => options.method === "POST"
    ? new Response(JSON.stringify({ submission: { id: draftId, status: "DRAFT" } }), { headers: { "X-Request-ID": "aaaa33334444" } })
    : new Response(JSON.stringify({ submission: app.state.current }));
  await app.submitCurrent();
  const report = app.supportReportPayload();
  assert.equal(report.category, "submit_failed");
  assert.equal(report.diagnostics.last_failure.status, 200);
  assert.equal(report.diagnostics.last_failure.reference, "aaaa33334444");
  assert.equal(report.diagnostics.last_failure.code, "invalid_response");
});

test("failed session refresh during save reconciliation cannot replace the initiating failure", async () => {
  const { ctx, app } = harness({ workflow: true });
  app.state.current = { id: draftId, version: 1, status: "DRAFT", revision: { id: "revision-a" } };
  app.state.editSequence = 1;
  ctx.fetch = async (_path, options) => {
    if (options.method === "PATCH") throw new TypeError("private network failure");
    return new Response('{"error":"unauthorized"}', { status: 401 });
  };
  assert.equal(await app.autosave({ immediate: true }), false);
  const d = app.supportReportPayload().diagnostics;
  assert.equal(d.last_failure.operation, "save");
  assert.equal(d.last_failure.code, "network_error");
  assert.ok(d.recent_requests.some((event) => event.operation === "session" && event.status === 401));
});

test("an independent later open failure becomes current after a successful save retry", async () => {
  const { ctx, app } = harness();
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}`, { method: "PATCH", json: {} }));
  ctx.fetch = async () => new Response('{"submission":{}}');
  await app.api(`/api/writers/submissions/${draftId}`, { method: "PATCH", json: {} });
  ctx.fetch = async () => new Response('{"error":"not_found"}', { status: 404 });
  await assert.rejects(app.api(`/api/writers/submissions/${draftId}`));
  const failure = app.supportReportPayload().diagnostics.last_failure;
  assert.equal(failure.operation, "open");
  assert.equal(failure.status, 404);
});

test("additional link label is rejected locally with its field and row", async () => {
  const {ctx, app} = harness();
  ctx.URL = URL;
  const values = {
    title:"Test", work_type:"ФФ", genre:"Джен", description:"Раз. Два. Три.",
    external_url:"https://ficbook.net/readfic/1",
    details:{rating:"R",size_category:"макси",completion:"в процессе",visual_mode:"palette",
      fandom:"Test",main_genres:["Драма"],warnings_present:"no",extra_links:["Телеграм-канал","https://t.me/+Example"] }
  };
  app.setFields(values);
  assert.throws(() => app.validateReadyForm(), e => e.targetId === "extraLinksInput" && /записи №1/.test(e.message));
  ctx.fetch = () => { assert.fail("Invalid form must not send requests"); };
  await app.submitCurrent();
  assert.equal(app.supportReportPayload().diagnostics.last_failure.field, "extra_links");
  for (const link of ["https://t.me/+Example", "@test_channel", "t.me/test_channel", "http://t.me/test_channel", "https://example.org/work"]) {
    values.details.extra_links = [link];
    assert.doesNotThrow(() => app.validateReadyForm());
  }
  for (const link of ["http://example.org", "javascript:alert(1)", "https://user:pass@example.org", "https://t.me/"]) {
    values.details.extra_links = [link];
    assert.throws(() => app.validateReadyForm(), e => e.targetId === "extraLinksInput");
  }
});

test("submit error moves to the exact field and scrolls without opening keyboard", () => {
  const {app,node} = harness();
  const events = [];
  const target = node("descriptionInput");
  const wrapper = {before: banner => events.push(["before",banner]), classList:{add: x=>events.push(["highlight",x]),remove(){} }};
  target.closest = selector => selector === ".hidden" ? null : wrapper;
  target.setAttribute = (name,value) => events.push([name,value]);
  target.removeAttribute = name => events.push(["remove", name]);
  node("reloadRequired").before = banner => events.push(["restore", banner]);
  node("editorError").scrollIntoView = opts => events.push(["scroll",opts.block]);
  const error = Object.assign(new Error("Описание: нужно 3 предложения"), {targetId:"descriptionInput"});
  app.setEditorError(error.message,error,"submit");
  assert.ok(events.some(e => e[0] === "before" && e[1] === node("editorError")));
  assert.ok(events.some(e => e[0] === "highlight"));
  assert.ok(events.some(e => e[0] === "scroll"));
  assert.ok(events.some(e => e[0] === "aria-invalid" && e[1] === "true"));
  const scrolls = events.filter(e => e[0] === "scroll").length;
  app.setEditorError("");
  assert.ok(events.some(e => e[0] === "remove" && e[1] === "aria-invalid"));
  app.setEditorError("Background save failed", new Error("network error"), "save");
  assert.equal(events.filter(e => e[0] === "scroll").length, scrolls);
});

test("server validation for additional links is distinct from the main work link", async () => {
  const {ctx,app} = harness();
  ctx.fetch = async () => new Response(JSON.stringify({error:"validation_error",message:"extra_links: external_url must be an HTTPS URL without credentials"}), {status:422});
  await assert.rejects(app.api("/api/writers/submissions/test/submit",{method:"POST",json:{}}),
    e => e.field === "extra_links" && /Дополнительные ссылки/.test(e.message));
});

test("a blocked Telegram SDK does not prevent server verification of signed launch data", async () => {
  const signed = "auth_date=123&user=" + encodeURIComponent(JSON.stringify({ id: 77, first_name: "A+B" })) + "&hash=signature";
  const { ctx, app } = harness({ telegram: null, hash: "#tgWebAppData=" + encodeURIComponent(signed) });
  const calls = [];
  ctx.fetch = async (path, options) => {
    calls.push(path);
    assert.equal(JSON.parse(options.body).init_data, signed);
    return new Response(null, { status: 204 });
  };
  await app.bootstrapSession();
  assert.deepEqual(calls, ["/api/writers/session"]);
  assert.equal(app.state.bootstrapped, true);
  assert.equal(app.emergencyBackupKey(), "ikf-writers-unsaved-v1:77");
  assert.equal(app.supportReportPayload().init_data, signed);
});

test("missing SDK and launch data cannot open a blank unauthenticated form", async () => {
  const { ctx, app } = harness({ telegram: null });
  ctx.fetch = async () => { assert.fail("no request without launch data"); };
  await assert.rejects(app.bootstrapSession(), { code: "telegram_unavailable" });
  assert.equal(app.state.bootstrapped, false);
  assert.equal(app.emergencyBackupKey(), null);
  await app.newDraft();
  assert.equal(app.state.createKey, null);
});

test("unverified launch data never enables account-scoped drafts", async () => {
  const signed = "user=" + encodeURIComponent(JSON.stringify({ id: 77 })) + "&hash=invalid";
  const { ctx, app } = harness({ telegram: null, hash: "#tgWebAppData=" + encodeURIComponent(signed) });
  ctx.fetch = async () => new Response('{"error":"telegram_auth_invalid"}', { status: 401 });
  await assert.rejects(app.bootstrapSession(), { code: "telegram_auth_invalid" });
  assert.equal(app.state.bootstrapped, false);
  assert.equal(app.emergencyBackupKey(), null);
});

test("the real SDK takes precedence over hash fallback, and its signed user scopes backups", async () => {
  const signed = "user=" + encodeURIComponent(JSON.stringify({ id: 77 })) + "&hash=signature";
  const { ctx, app } = harness({ telegram: { WebApp: { initData: signed, initDataUnsafe: { user: { id: 999 } } } }, hash: "#tgWebAppData=other" });
  ctx.fetch = async (_path, options) => {
    assert.equal(JSON.parse(options.body).init_data, signed);
    return new Response(null, { status: 204 });
  };
  await app.bootstrapSession();
  assert.equal(app.emergencyBackupKey(), "ikf-writers-unsaved-v1:77");
});

test("the new-work button stays disabled until the session cookie is confirmed by a workspace read", async () => {
  const signed = "user=" + encodeURIComponent(JSON.stringify({ id: 77 })) + "&hash=signature";
  const { ctx, app, node } = harness({ telegram: null, hash: "#tgWebAppData=" + encodeURIComponent(signed) });
  let acceptsCookie = false;
  const retry = node("retryConnectionButton");
  const hidden = new Set();
  retry.classList.add = name => hidden.add(name);
  retry.classList.remove = name => hidden.delete(name);
  ctx.fetch = async (path) => path === "/api/writers/session"
    ? new Response(null, { status: 204 })
    : acceptsCookie
      ? new Response('{"items":[]}')
      : new Response('{"error":"unauthorized"}', { status: 401 });
  app.setLoadWorkspace(() => app.api("/api/writers/submissions"));
  await app.initializeWorkspace();
  assert.equal(app.state.bootstrapped, false);
  assert.equal(node("newWorkButton").disabled, true);
  assert.equal(hidden.has("hidden"), false);
  assert.equal(app.emergencyBackupKey(), null);
  acceptsCookie = true;
  await app.initializeWorkspace();
  assert.equal(app.state.bootstrapped, true);
  assert.equal(node("newWorkButton").disabled, false);
  assert.equal(hidden.has("hidden"), true);
  assert.equal(app.emergencyBackupKey(), "ikf-writers-unsaved-v1:77");
});

test("an HTML success or unexpected JSON is not a session confirmation", async () => {
  const signed = "user=" + encodeURIComponent(JSON.stringify({ id: 77 })) + "&hash=signature";
  const { ctx, app } = harness({ telegram: null, hash: "#tgWebAppData=" + encodeURIComponent(signed) });
  ctx.fetch = async () => new Response('{"ok":true}');
  await assert.rejects(app.bootstrapSession(), { code: "invalid_response" });
  assert.equal(app.state.bootstrapped, false);
});
