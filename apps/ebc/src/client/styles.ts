/** txri-gov page styles for generated plugins — product design system (shared verbatim by ebc/ucr/wst; prefix inherited from the TAX sample). */
export const CSS = `
.txri-shell, .txri-gov {
  --txri-brand: var(--dsw-alias-brand, #4d6bfe);
  --txri-brand-strong: #3554e8;
  --txri-brand-soft: #eef2ff;
  --txri-ink: var(--dsw-alias-label-primary, #172033);
  --txri-ink-2: #3d4759;
  --txri-ink-3: #5f6b7e;
  --txri-line: #e5e8f0;
  --txri-line-strong: #8a94a6;
  --txri-surface: #ffffff;
  --txri-bg: #f5f7fb;
  --txri-ok: #0f8a55;
  --txri-ok-bg: #ecfdf3;
  --txri-warn: #b25e09;
  --txri-warn-bg: #fffaeb;
  --txri-err: #c92a2a;
  --txri-err-bg: #fef3f2;
  --txri-radius: 12px;
  --txri-shadow: 0 1px 2px rgba(16,24,40,.04), 0 10px 28px -18px rgba(16,24,40,.22);
  font-family: var(--dsw-font-family, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  line-height: 1.5;
  color: var(--txri-ink);
}
.txri-shell {
  width: 100%; box-sizing: border-box;
  max-width: 1240px;
  margin: 0 auto;
  padding: 22px 28px 56px;
  background: transparent;
}
.txri-gov { font-size: 13px; line-height: 1.5; color: inherit; }

/* ── Hero header ─────────────────────────────────────────────── */
.txri-hero {
  display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap;
  padding: 20px 24px; margin: 0 0 16px;
  border: 1px solid #e3e8f7; border-radius: 18px;
  background:
    radial-gradient(120% 160% at 100% 0%, rgba(77,107,254,.14) 0%, rgba(77,107,254,0) 52%),
    linear-gradient(135deg, #f3f6ff 0%, #ffffff 58%, #f7f9ff 100%);
  box-shadow: 0 1px 2px rgba(16,24,40,.03), 0 16px 40px -30px rgba(53,84,232,.45);
}
.txri-hero-main { display: flex; align-items: center; gap: 16px; min-width: 0; }
.txri-mark {
  width: 46px; height: 46px; flex-shrink: 0; display: grid; place-items: center;
  border-radius: 14px; color: #fff; font-size: 20px;
  background: linear-gradient(145deg, #5f7cff 0%, #3554e8 100%);
  box-shadow: 0 8px 18px -6px rgba(53,84,232,.55), inset 0 1px 0 rgba(255,255,255,.35);
}
.txri-hero-text { min-width: 0; }
.txri-eyebrow {
  font-size: 11px; letter-spacing: .14em; text-transform: uppercase; font-weight: 700;
  color: var(--txri-brand-strong); margin-bottom: 4px;
}
.txri-hero-title { margin: 0; font-size: 21px; font-weight: 750; letter-spacing: -.015em; color: var(--txri-ink); line-height: 1.25; }
.txri-hero-sub { margin: 5px 0 0; font-size: 12.5px; color: var(--txri-ink-2); }
.txri-hero-chips { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.txri-chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 11px; border-radius: 999px; font-size: 11.5px; font-weight: 600;
  color: var(--txri-brand-strong); background: rgba(255,255,255,.85);
  border: 1px solid #d9e1ff; box-shadow: 0 1px 2px rgba(16,24,40,.04);
}
.txri-chip::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .65; }
.txri-chip-muted { color: var(--txri-ink-2); border-color: var(--txri-line); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-weight: 500; }
.txri-chip-muted::before { display: none; }

/* ── Flow stepper + tabs ─────────────────────────────────────── */
.txri-steps { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 12px; font-size: 12px; counter-reset: txri-flow; }
.txri-step {
  display: inline-flex; align-items: center; gap: 7px;
  padding: 5px 12px 5px 7px; border-radius: 999px; border: 1px solid var(--txri-line);
  background: var(--txri-surface); color: var(--txri-ink-3); font-weight: 600;
}
.txri-step::before {
  counter-increment: txri-flow; content: counter(txri-flow);
  width: 19px; height: 19px; border-radius: 50%; display: grid; place-items: center;
  font-size: 10.5px; font-weight: 700; background: #eef1f6; color: var(--txri-ink-3);
}
.txri-step.done { color: var(--txri-ok); border-color: #b7e4cd; background: var(--txri-ok-bg); }
.txri-step.done::before { background: #16a36a; color: #fff; content: "✓"; }
.txri-step.current { color: #fff; border-color: transparent; background: linear-gradient(135deg, #5f7cff, #3554e8); box-shadow: 0 4px 12px -4px rgba(53,84,232,.55); }
.txri-step.current::before { background: rgba(255,255,255,.24); color: #fff; }
.txri-step-sep { color: var(--txri-ink-3); opacity: .6; font-size: 11px; }

.txri-tabbar {
  display: flex; gap: 4px; flex-wrap: wrap; align-items: center;
  padding: 4px; margin: 0 0 16px; width: fit-content; max-width: 100%;
  background: #eceff6; border-radius: 12px; border: 1px solid #e3e7f0;
}
.txri-tabbar button {
  border: 1px solid transparent; background: transparent; color: var(--txri-ink-2);
  border-radius: 9px; padding: 7px 16px; font-size: 12.5px; font-weight: 600; cursor: pointer;
  transition: background .15s, color .15s, box-shadow .15s;
}
.txri-tabbar button:hover { background: rgba(255,255,255,.7); color: var(--txri-ink); }
.txri-tabbar button.txri-primary {
  background: var(--txri-surface); color: var(--txri-brand-strong);
  border-color: #dfe6ff; box-shadow: 0 1px 3px rgba(16,24,40,.1);
}

/* ── Headings / text ─────────────────────────────────────────── */
.txri-gov h3 { margin: 0 0 4px; font-size: 18px; font-weight: 700; letter-spacing: -.01em; color: var(--txri-ink); }
.txri-gov h4 { margin: 14px 0 6px; font-size: 13.5px; font-weight: 700; color: var(--txri-ink); }
.txri-gov h5 { margin: 10px 0 4px; font-size: 12px; font-weight: 650; color: var(--txri-ink-2); }
.txri-gov .txri-sub { color: var(--txri-ink-2); margin: 0 0 14px; font-size: 12.5px; }
.txri-gov .txri-note { color: var(--txri-ink-2); font-size: 12px; margin: 6px 0; line-height: 1.6; }
.txri-gov .txri-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11.5px; }
.txri-gov .txri-err { color: var(--txri-err); background: var(--txri-err-bg); border: 1px solid #fbd5d2; border-radius: 10px; padding: 9px 12px; margin: 8px 0; font-weight: 500; }
.txri-gov .txri-ok { color: var(--txri-ok); background: var(--txri-ok-bg); border: 1px solid #b7e4cd; border-radius: 10px; padding: 8px 12px; margin: 8px 0; font-size: 12px; font-weight: 550; display: inline-block; }

/* ── Toolbar / form controls ─────────────────────────────────── */
.txri-gov .txri-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
.txri-gov .txri-controlbar {
  padding: 12px 14px; border: 1px solid var(--txri-line); border-radius: 12px;
  background: var(--txri-surface); box-shadow: var(--txri-shadow); margin-bottom: 12px;
}
.txri-gov label { color: var(--txri-ink-2); font-size: 12px; font-weight: 550; }
.txri-gov button {
  cursor: pointer; border: 1px solid var(--txri-line-strong); background: var(--txri-surface); color: var(--txri-ink);
  border-radius: 9px; padding: 6px 12px; font-size: 12px; font-weight: 550; line-height: 1.35;
  font-family: inherit; transition: background .15s, border-color .15s, box-shadow .15s, transform .05s;
  white-space: nowrap;
}
.txri-gov button:hover:not(:disabled) { border-color: #b8c1d4; background: #f8faff; }
.txri-gov button:active:not(:disabled) { transform: translateY(.5px); }
.txri-gov button:focus-visible, .txri-tabbar button:focus-visible {
  outline: 2px solid var(--txri-brand); outline-offset: 2px;
}
.txri-gov button:disabled { opacity: .48; cursor: default; }
.txri-gov button.txri-primary {
  border-color: transparent; color: #fff; font-weight: 650;
  background: linear-gradient(135deg, #5f7cff 0%, #405ff2 100%);
  box-shadow: 0 6px 14px -6px rgba(53,84,232,.55), inset 0 1px 0 rgba(255,255,255,.22);
}
.txri-gov button.txri-primary:hover:not(:disabled) { background: linear-gradient(135deg, #506fff 0%, #3552e6 100%); border-color: transparent; }
.txri-gov button.txri-danger { border-color: #f2b8b5; color: var(--txri-err); background: #fff; }
.txri-gov button.txri-danger:hover:not(:disabled) { background: var(--txri-err-bg); border-color: #e89b97; }
.txri-gov select, .txri-gov input, .txri-gov textarea {
  background: var(--txri-surface); color: var(--txri-ink);
  border: 1px solid var(--txri-line-strong); border-radius: 9px;
  padding: 6px 10px; font-size: 12px; max-width: 100%; font-family: inherit; line-height: 1.4;
  box-sizing: border-box; transition: border-color .15s, box-shadow .15s;
}
.txri-gov select { min-height: 32px; padding-right: 26px; }
.txri-gov input[type="checkbox"] { padding: 0; width: 15px; height: 15px; accent-color: var(--txri-brand); }
.txri-gov textarea { padding: 9px 11px; resize: vertical; }
.txri-gov select:hover, .txri-gov input:hover, .txri-gov textarea:hover { border-color: #b8c1d4; }
.txri-gov select:focus, .txri-gov input:focus, .txri-gov textarea:focus {
  outline: none; border-color: var(--txri-brand); box-shadow: 0 0 0 3px rgba(77,107,254,.14);
}

/* ── Panels / cards / stats ──────────────────────────────────── */
.txri-gov .txri-panel {
  border: 1px solid var(--txri-line); border-radius: 16px; padding: 16px 18px;
  background: var(--txri-surface); box-shadow: var(--txri-shadow);
}
.txri-gov .txri-card {
  border: 1px solid var(--txri-line); border-radius: 14px; padding: 14px 16px; margin: 10px 0;
  background: linear-gradient(180deg, #ffffff 0%, #fcfdff 100%);
  box-shadow: 0 1px 2px rgba(16,24,40,.03);
}
.txri-kv { display: block; border: none; margin: 6px 0; }
.txri-kv tbody { display: flex; flex-wrap: wrap; gap: 4px 8px; }
.txri-kv tr { display: inline-flex; gap: 6px; padding: 3px 10px; border-radius: 999px; border: 1px solid #e7ebf4; background: #f5f7fc; font-size: 11.5px; line-height: 1.5; }
.txri-kv td { padding: 0; border: none; }
.txri-kv td:first-child { font-weight: 600; color: var(--txri-ink-2); }
.txri-kv td.txri-mono { color: var(--txri-ink); }
.txri-strong { font-weight: 650; color: var(--txri-ink); }
.txri-gov .txri-card > h4 { margin: 0 0 8px; font-size: 13.5px; font-weight: 700; color: var(--txri-ink); }
.txri-gov .txri-card > strong { display: block; margin: 0 0 8px; font-size: 12.5px; font-weight: 650; color: var(--txri-ink-2); }
.txri-gov .txri-row { display: flex; gap: 10px; flex-wrap: wrap; margin: 6px 0; align-items: center; }
.txri-gov .txri-stat {
  min-width: 112px; flex: 1 1 120px; display: flex; flex-direction: column; gap: 2px;
  padding: 10px 12px; border-radius: 12px; background: #f8faff; border: 1px solid #e7ecff;
}
.txri-gov .txri-stat .k { color: var(--txri-ink-2); font-size: 11px; font-weight: 550; }
.txri-gov .txri-stat .v { font-size: 20px; font-weight: 750; color: var(--txri-ink); font-variant-numeric: tabular-nums; line-height: 1.2; }
.txri-gov .txri-chart svg { display: block; max-width: 100%; color: var(--txri-brand-strong); }
.txri-gov .txri-chart svg text { fill: var(--txri-ink-2); font-weight: 550; font-size: 11px; }
.txri-gov .txri-chart { margin: 8px 0 12px; padding: 10px 12px; border-radius: 12px; background: #fbfcff; border: 1px solid #eef1f8; }
.txri-gov .txri-chart .txri-note { color: var(--txri-ink-2); }

/* ── Tables ──────────────────────────────────────────────────── */
.txri-gov table {
  width: 100%; border-collapse: separate; border-spacing: 0; margin: 8px 0 14px; font-size: 12px;
  border: 1px solid var(--txri-line); border-radius: 12px; overflow: hidden; background: var(--txri-surface);
}
.txri-gov th, .txri-gov td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eef0f6; vertical-align: top; }
.txri-gov th { background: #f8f9fc; color: var(--txri-ink-2); font-weight: 650; font-size: 11.5px; white-space: nowrap; }
.txri-gov tbody tr:last-child td { border-bottom: none; }
.txri-gov tbody tr:hover td { background: #fafbff; }
.txri-gov .txri-kv { width: auto; border: none; background: transparent; }
.txri-gov .txri-kv td { border-bottom: none; padding: 2px 12px 2px 0; }

/* ── Tags / callouts / lists ─────────────────────────────────── */
.txri-gov .tag {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 600; border: 1px solid transparent; background: #f2f4f7; color: #475467; white-space: nowrap;
}
.txri-gov .tag.ok, .txri-gov .tag.success { border-color: #abefc6; color: var(--txri-ok); background: var(--txri-ok-bg); }
.txri-gov .tag.warn { border-color: #fedf89; color: var(--txri-warn); background: var(--txri-warn-bg); }
.txri-gov .tag.err, .txri-gov .tag.danger { border-color: #fecdca; color: var(--txri-err); background: var(--txri-err-bg); }
.txri-gov .tag.accent, .txri-gov .tag.info { border-color: #d9e1ff; color: var(--txri-brand-strong); background: var(--txri-brand-soft); }
.txri-gov .tag.muted { opacity: .75; }
.txri-gov .txri-callout { border: 1px solid var(--txri-line); border-left: 4px solid currentColor; border-radius: 10px; padding: 9px 12px; margin: 8px 0; background: #fbfcff; }
.txri-gov .txri-callout-info { color: var(--txri-brand-strong); }
.txri-gov .txri-callout-success { color: var(--txri-ok); }
.txri-gov .txri-callout-warning { color: var(--txri-warn); }
.txri-gov .txri-callout-error { color: var(--txri-err); }
.txri-gov .txri-warnbox {
  border: 1px solid #fedf89; border-left: 4px solid #f79009; border-radius: 10px;
  background: var(--txri-warn-bg); color: #93370d; padding: 9px 12px; margin: 8px 0; font-size: 12px; font-weight: 500;
}
.txri-gov ul { margin: 4px 0 10px; padding-left: 18px; }
.txri-gov li { margin: 3px 0; }
.txri-gov .txri-exp { margin: 6px 0 8px; padding: 8px 10px; border-left: 3px solid #c7d2fe; border-radius: 0 8px 8px 0; background: #f8faff; }
.txri-gov .txri-thbtn { cursor: pointer; border: none; background: transparent; color: var(--txri-ink-2); font: inherit; font-weight: 650; padding: 0; }
.txri-gov .txri-thbtn:hover { color: var(--txri-brand-strong); }

/* ── Progress / timeline / review ────────────────────────────── */
.txri-gov .txri-pbar { width: 120px; height: 7px; border-radius: 999px; background: #e9edf5; overflow: hidden; margin: 4px 0; }
.txri-gov .txri-pfill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #7d93ff, #405ff2); }
.txri-gov .txri-timeline ul { list-style: none; margin: 6px 0; padding-left: 12px; border-left: 2px solid var(--txri-line); }
.txri-gov .txri-timeline li { margin: 0 0 10px 8px; }
.txri-gov .txri-tabs .txri-bar { margin-bottom: 6px; }
.txri-gov .txri-num { text-align: right; font-variant-numeric: tabular-nums; }
.txri-gov .txri-cellbar { display: flex; align-items: center; gap: 6px; min-width: 90px; }
.txri-gov .txri-cellbar .txri-pfill { flex: 0 0 auto; min-width: 2px; }
.txri-gov .txri-spark { display: inline-block; vertical-align: middle; margin-left: 8px; opacity: .85; }
.txri-gov .txri-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.08fr); gap: 18px; align-items: start; }
.txri-gov .txri-layout > .txri-panel:first-child { position: sticky; top: 12px; max-height: calc(100vh - 28px); overflow: auto; }
.txri-gov .txri-layout > .txri-panel:first-child table { font-size: 11.5px; }
.txri-gov .txri-layout > .txri-panel:first-child th, .txri-gov .txri-layout > .txri-panel:first-child td { padding: 6px 6px; }
.txri-gov .txri-cand-row { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; margin: 8px 0; }
.txri-gov button.txri-decision-active { font-weight: 700; box-shadow: 0 0 0 3px rgba(80, 110, 249, 0.35), inset 0 0 0 1px rgba(80, 110, 249, 0.6); }
.txri-gov .txri-cand-row label { gap: 6px; padding: 3px 4px; cursor: pointer; }
.txri-gov .txri-section { border-top: 1px solid var(--txri-line); margin-top: 14px; padding-top: 12px; }
.txri-gov details.txri-section summary { cursor: pointer; font-weight: 650; color: var(--txri-ink-2); user-select: none; }
.txri-gov details.txri-section summary:hover { color: var(--txri-brand-strong); }
.txri-gov .txri-cand-row button[data-e2e="refill-rerun"], .txri-gov .txri-cand-row button[data-e2e="refill-query"] { font-size: 11px; padding: 4px 9px; }
.txri-gov .ow-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 140px;
  padding: 20px; border: 1.5px dashed #d6dcea; border-radius: 14px; color: var(--txri-ink-2); font-size: 12.5px; text-align: center;
  background: linear-gradient(180deg, #fbfcff 0%, #f7f9ff 100%);
}
.txri-gov .ow-empty::before { content: "◌"; font-size: 24px; color: #a9b4cc; line-height: 1; }
.txri-gov .txri-result-meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 8px 0 10px; }

.txri-shell {
  width: 100%; box-sizing: border-box;
  background: #f6f8fc; border: 1px solid #e9edf5; border-radius: 20px;
  max-width: 1320px; padding: 20px 24px 46px; margin: 10px auto 0;
}
.txri-gov h4::before {
  content: ""; display: inline-block; width: 3px; height: 12px; border-radius: 2px;
  background: var(--txri-brand); margin-right: 7px; vertical-align: -1px; opacity: .9;
}
.txri-gov input:disabled, .txri-gov select:disabled, .txri-gov textarea:disabled {
  background: #f7f9fc; border-color: #e9edf4; color: #5b6577; opacity: 1; -webkit-text-fill-color: #5b6577;
}
.txri-gov .txri-panel > p.txri-note.txri-mono {
  display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 8px;
  background: #f5f7fc; border: 1px solid #e7ebf4; color: var(--txri-ink-2); width: fit-content;
}
.txri-gov .txri-layout { grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr); }
.txri-gov .txri-layout > .txri-panel { min-width: 0; overflow-x: auto; }
.txri-gov .txri-layout > .txri-panel:first-child th, .txri-gov .txri-layout > .txri-panel:first-child td { padding: 6px 5px; font-size: 11px; }
.txri-gov .txri-layout > .txri-panel:first-child td.txri-mono { white-space: nowrap; word-break: normal; overflow-wrap: normal; }
.txri-gov .txri-layout > .txri-panel:first-child table { margin-bottom: 4px; }
.txri-gov .txri-form-card { padding: 16px 18px; margin: 8px 0 14px; }
.txri-tabbar { position: sticky; top: 8px; z-index: 30; box-shadow: 0 4px 14px -10px rgba(16,24,40,.28); }
.txri-gov button.txri-segbtn { border-color: var(--txri-line-strong); background: #fff; color: var(--txri-ink); }
.txri-gov button.txri-segbtn:hover:not(:disabled) { background: #f5f8ff; border-color: #b7c4ff; }
.txri-gov button.txri-segbtn.on { background: var(--txri-brand-soft); border-color: #b7c4ff; color: var(--txri-brand-strong); font-weight: 650; box-shadow: none; }
.txri-gov button.txri-primary:disabled, .txri-gov button.txri-danger:disabled { background: #f2f4f7; color: #667085; border-color: #d0d6e0; box-shadow: none; opacity: 1; }
.txri-gov input::placeholder, .txri-gov textarea::placeholder { color: #667085; opacity: 1; }
.txri-gov button.txri-secondary { background: #fff; color: var(--txri-ink-2); }
.txri-precheck-card { padding: 12px 14px; margin-bottom: 10px; border: 1px solid var(--txri-line); border-left: 4px solid var(--txri-brand); border-radius: 12px; background: #fbfcff; }
.txri-precheck-card.ok { border-left-color: var(--txri-ok); background: #fbfffd; }
.txri-precheck-card.warn { border-left-color: var(--txri-warn); background: #fffdf7; }
.txri-precheck-card > p { margin: 4px 0; }
.txri-precheck-card .txri-pbar { width: 100%; margin: 6px 0; }
.txri-empty-guide { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 28px 24px; border: 1.5px dashed #d6dcea; border-radius: 16px; background: linear-gradient(180deg, #fbfcff 0%, #f5f8ff 100%); text-align: center; }
.txri-empty-icon { width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center; font-size: 22px; color: var(--txri-brand-strong); background: var(--txri-brand-soft); border: 1px solid #d9e1ff; }
.txri-empty-guide h4 { margin: 2px 0 0; font-size: 15px; font-weight: 720; color: var(--txri-ink); }
.txri-empty-guide h4::before { display: none; }
.txri-empty-steps { display: flex; flex-direction: column; gap: 6px; margin: 6px 0 2px; padding: 0; list-style: none; text-align: left; counter-reset: eg; }
.txri-empty-steps li { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; color: var(--txri-ink-2); counter-increment: eg; }
.txri-empty-steps li::before { content: counter(eg); flex-shrink: 0; width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; font-size: 10.5px; font-weight: 700; color: var(--txri-brand-strong); background: #eef2ff; border: 1px solid #d9e1ff; }
.txri-empty-outcome { margin: 4px 0 0; padding: 6px 12px; border-radius: 999px; background: #eef2ff; border: 1px solid #dfe6ff; color: var(--txri-brand-strong); font-size: 11.5px; font-weight: 600; }
.txri-gov input:disabled, .txri-gov select:disabled, .txri-gov textarea:disabled { background: transparent; border-color: transparent; color: var(--txri-ink); padding-left: 0; padding-right: 0; opacity: 1; -webkit-text-fill-color: var(--txri-ink); }
.txri-gov select:disabled { appearance: none; -webkit-appearance: none; }
.txri-gov > table td.txri-mono { white-space: nowrap; word-break: normal; }
.txri-gov > table td:last-child { white-space: nowrap; }
.txri-gov > table td:last-child button { margin-right: 4px; }
.txri-gov .txri-inline-err { margin: 10px 0; position: sticky; top: 8px; z-index: 40; }
.txri-gov .txri-card-err { margin: 10px 0; border-color: #fecdca; background: var(--txri-err-bg); color: var(--txri-err); }
.txri-meta-grid { display: flex; flex-direction: column; gap: 4px; margin: 6px 0 8px; }
.txri-meta-row { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: center; font-size: 12px; color: var(--txri-ink-2); }
.txri-meta-kv { display: inline-flex; align-items: center; gap: 4px; }
.txri-nowrap { white-space: nowrap; }
.txri-gov .txri-section table { display: block; overflow-x: auto; max-width: 100%; }
.txri-gov .txri-section table td.txri-mono, .txri-gov .txri-section table th { white-space: nowrap; word-break: normal; overflow-wrap: normal; }
.txri-gov .txri-panel > table { display: block; overflow-x: auto; max-width: 100%; }
.txri-gov .txri-panel > table td.txri-mono { white-space: nowrap; word-break: normal; }
.txri-gov .txri-layout > .txri-panel:first-child td .txri-note { max-width: 150px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.txri-gov .txri-layout > .txri-panel:first-child td:last-child { white-space: nowrap; }
.txri-gov .tag.human { border-color: #c7d2fe; color: #3245c4; background: #eef2ff; }
.txri-approval-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.txri-approval-summary { display: flex; flex-direction: column; gap: 3px; padding: 10px 12px; border: 1px solid #e7ecff; border-radius: 10px; background: #f8faff; font-size: 12.5px; color: var(--txri-ink); }
.txri-approval-fields { width: 100%; margin: 8px 0; }
.txri-approval-fields td { padding: 5px 8px; border-bottom: 1px solid #eef0f6; }
.txri-approval-fields td:first-child { width: 130px; color: var(--txri-ink-2); font-weight: 600; }
.txri-approval-proof { word-break: break-all; }
.txri-json-adv { margin: 8px 0; }
.txri-json-adv summary { cursor: pointer; font-size: 12px; color: var(--txri-ink-2); font-weight: 600; user-select: none; }
.txri-json-adv summary:hover { color: var(--txri-brand-strong); }
.txri-json-adv textarea, .txri-json-adv pre { margin-top: 6px; }
.txri-gov .txri-attr-grid { display: flex; flex-wrap: wrap; gap: 6px 10px; margin-top: 4px; }
.txri-gov .txri-attr { display: inline-flex; align-items: baseline; gap: 5px; padding: 2px 8px; border-radius: 6px; background: #f6f8fc; border: 1px solid #e9edf5; font-size: 11.5px; }
.txri-gov .txri-attr em { font-style: normal; color: var(--txri-ink-2); font-weight: 600; }
.txri-gov .txri-attr b { color: var(--txri-ink); font-weight: 650; }
/* ── Round4: full-width sticky tabs, sticky review form, approval card, compare ── */
.txri-tabbar { width: 100%; box-sizing: border-box; background: rgba(238,241,247,.97); backdrop-filter: blur(8px); border-color: #dfe4ee; }
.txri-approval-card { border: 1.5px solid #f0c36d; box-shadow: 0 10px 28px -18px rgba(180, 110, 0, .38); margin: 10px 0 14px; }
.txri-review-form { position: sticky; bottom: 10px; z-index: 20; background: #fff; border: 1px solid var(--txri-line); border-radius: 12px; padding: 10px 12px 12px; margin-top: 14px; box-shadow: 0 -10px 26px -18px rgba(16,24,40,.34); }
.txri-review-form h4 { margin-top: 0; }
.txri-cmp-summary { margin: 8px 0; padding: 10px 12px; border: 1px solid #dfe6ff; border-left: 4px solid var(--txri-brand); border-radius: 10px; background: #f8faff; }
.txri-cmp-lead { margin: 0 0 2px; font-size: 13px; font-weight: 700; color: var(--txri-ink); }
.txri-cmp-summary .txri-note { margin: 2px 0; }
.txri-rule-added { color: var(--txri-ok); font-weight: 600; font-size: 12px; }
.txri-rule-removed { color: var(--txri-err); font-weight: 600; font-size: 12px; }


/* Round5: queue table fits 640px column (no horizontal clipping of actions) */
.txri-gov .txri-layout > .txri-panel:first-child table.txri-queue-table { display: table; table-layout: fixed; width: 100%; max-width: 100%; overflow: visible; font-size: 11px; }
.txri-gov .txri-submit-bar { position: sticky; bottom: 0; z-index: 3; padding: 8px 0; background: #ffffff; border-top: 1px solid #e6e9f2; box-shadow: 0 -4px 12px rgba(16, 24, 40, 0.06); }
.txri-queue-table th, .txri-queue-table td { padding: 6px 4px; white-space: normal; word-break: break-word; overflow-wrap: anywhere; vertical-align: middle; }
.txri-queue-table th:nth-child(1), .txri-queue-table td:nth-child(1) { width: 30%; }
.txri-queue-table th:nth-child(2), .txri-queue-table td:nth-child(2) { width: 17%; }
.txri-queue-table th:nth-child(3), .txri-queue-table td:nth-child(3) { width: 14%; }
.txri-queue-table th:nth-child(4), .txri-queue-table td:nth-child(4) { width: 15%; }
.txri-queue-table th:nth-child(5), .txri-queue-table td:nth-child(5) { width: 18%; }
.txri-queue-table th:nth-child(6), .txri-queue-table td:nth-child(6) { width: 15%; }
.txri-queue-table td.txri-mono { white-space: normal; word-break: break-word; }
.txri-queue-table td .tag { max-width: 100%; white-space: normal; line-height: 1.3; }
.txri-queue-table td:last-child button { margin: 0; padding: 5px 8px; }

/* Round6: sr-only technical token, evidence score chips, top-aligned review form */
.txri-sr { position: absolute !important; left: -9999px; top: 0; width: 1px; height: 1px; overflow: hidden; opacity: 0; pointer-events: none; white-space: nowrap; }
.txri-scorechip { display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px; background: #eef2ff; border: 1px solid #dfe6ff; color: #3245c4; font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums; }
.txri-ruleid { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 10.5px; color: var(--txri-ink-3); margin-left: 4px; }
.txri-review-form { position: static; box-shadow: var(--txri-shadow); background: #fbfcff; border-color: #dfe6ff; }
.txri-gov .txri-section.txri-review-form { margin-top: 0; margin-bottom: 12px; }

/* Round11: opaque sticky tabs, scroll margins, review summary row */
.txri-tabbar { background: #eef1f7; border-color: #dfe4ee; box-shadow: 0 6px 16px -12px rgba(16,24,40,.35); }
.txri-gov .txri-card, .txri-gov .txri-panel, .txri-gov > h3, .txri-gov > h4, .txri-gov .txri-form-card { scroll-margin-top: 64px; }
.txri-form-summary { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 4px 0 8px; padding: 7px 10px; border-radius: 9px; background: #f4f7ff; border: 1px solid #dfe6ff; font-size: 12px; color: var(--txri-ink-2); }
.txri-form-summary b { color: var(--txri-ink); font-weight: 680; }
.txri-form-summary button { padding: 3px 8px; font-size: 11px; }
.txri-approval-summary { flex-direction: row; flex-wrap: wrap; gap: 4px 18px; align-items: center; }
.txri-step { cursor: default; font-size: 11px; padding: 3px 10px 3px 7px; background: transparent; border-color: transparent; color: var(--txri-ink-3); box-shadow: none; }
.txri-step.done { background: transparent; border-color: transparent; color: var(--txri-ok); }
.txri-step-sep { opacity: 0.4; }
.txri-approval-card { color: var(--txri-ink); }
.txri-approval-card .txri-approval-fields td:last-child { color: var(--txri-ink); font-weight: 550; }
.txri-gov input[type='file'] { font-size: 12px; color: var(--txri-ink-2); border: 1px dashed var(--txri-line-strong); border-radius: 8px; padding: 5px 8px; background: #fbfcff; max-width: 280px; }
@media (max-width: 980px) {
  .txri-shell { padding: 16px 16px 40px; }
  .txri-gov .txri-layout { grid-template-columns: 1fr; }
  .txri-gov .txri-layout > .txri-panel:first-child { position: static; max-height: none; }
  .txri-hero { padding: 16px; }
}
`
