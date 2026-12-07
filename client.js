/**
 * agents-plugin-dsh — browser half: render `plugin:agents-plugin-dsh/activity`
 * records as Chat cards.
 *
 * Hand-written in the loader format DSH client bundles use
 * (window.__ModuleLoader__.load with a CommonJS factory): no bundler, no JSX,
 * react and the harness UI primitives come from the app's module table.
 * The registration id must equal the package name.
 *
 * One record id is one Chat node: a tool run (start + end) or a single note
 * (narration / thinking). Cards reuse the harness TerminalBlock, DiffBlock,
 * ReadBlock and MarkdownText so they look like built-in tool cards; any render
 * failure falls back to plain text.
 */
window.__ModuleLoader__.load({
  id: "agents-plugin-dsh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    var react = require("react");
    var h = react.createElement;
    var primitives = null;
    try { primitives = require("@deepseek-ai/dsh-client-ui-primitives"); } catch (error) { primitives = null; }

    var RECORD = "plugin:agents-plugin-dsh/activity";
    var KIND = "agents-plugin-dsh-activity";

    // ---- conversation definition -------------------------------------------------

    function location(context) {
      return (context.start && context.start.location)
        || (context.matches[0] && context.matches[0].location)
        || { kind: "unresolved" };
    }

    var definition = {
      kind: KIND,
      target: "chat",
      match: function (event) {
        if (event.type !== RECORD) return null;
        var d = event.data;
        if (!d || d.v !== 1 || typeof d.id !== "string") return null;
        return { id: d.id, role: d.phase === "start" ? "start" : "update" };
      },
      start: function (_context, match) {
        var d = match.event.data;
        if (d.kind === "text" || d.kind === "thinking") {
          return { kind: d.kind, text: d.text || "", parent: d.parent };
        }
        if (d.kind === "grant") {
          return { kind: "grant", rules: Array.isArray(d.rules) ? d.rules : [] };
        }
        return {
          kind: "tool", tool: d.tool, card: d.card, title: d.title, parent: d.parent,
          command: d.command, path: d.path, diffs: d.diffs, input: d.input,
          status: "running",
        };
      },
      update: function (context, match) {
        var d = match.event.data;
        if (context.state === undefined) return context.state;
        if (d.phase === "delta") {
          return Object.assign({}, context.state, { text: (context.state.text || "") + (d.text || "") });
        }
        if (d.phase !== "end") return context.state;
        return Object.assign({}, context.state, { status: d.status, output: d.output });
      },
      // Streamed text arrives every few hundred ms; batch repaints to animation frames.
      publication: function (match) {
        return match.event.data && match.event.data.phase === "delta" ? "animation-frame" : "immediate";
      },
      buildViewNode: function (context) {
        var s = context.state;
        if (s === undefined) return null;
        var anchor = context.start ? context.start.event.seq : (context.matches[0] ? context.matches[0].event.seq : 0);
        // A streamed note that became the final answer, or one with no text yet, is not shown.
        var hidden = s.status === "superseded" || ((s.kind === "text" || s.kind === "thinking") && !s.text);
        return {
          key: context.key, kind: KIND, id: context.id, target: "chat",
          anchorSeq: anchor, location: location(context), visibility: hidden ? "hidden" : "visible",
          data: s,
        };
      },
    };

    // ---- labels for the harness primitives --------------------------------------

    var zh = typeof navigator !== "undefined" && /^zh/i.test(navigator.language || "");
    var toolbar = { codeLabel: zh ? "代码" : "Code", wrapLabel: zh ? "自动换行" : "Wrap", unwrapLabel: zh ? "不换行" : "No wrap" };
    var fold = {
      copy: zh ? "复制" : "Copy", copied: zh ? "已复制" : "Copied",
      collapseAria: zh ? "收起" : "Collapse", collapse: zh ? "收起" : "Collapse",
      expandAria: function (n) { return (zh ? "展开 " : "Expand ") + n; },
      expand: function (n) { return zh ? "展开 " + n + " 行" : "Show " + n + " more lines"; },
    };
    var terminalLabels = Object.assign({}, fold, {
      commandLine: function (n) { return (zh ? "命令第 " : "Command line ") + n; },
      signal: function (s) { return s; },
      exitCode: function (c) { return (zh ? "退出码 " : "exit ") + c; },
      noExitCode: zh ? "无退出码" : "no exit code",
      running: zh ? "运行中" : "Running", failed: zh ? "失败" : "Failed", done: zh ? "完成" : "Done",
      noOutput: zh ? "无输出" : "No output",
    });
    var diffLabels = Object.assign({}, toolbar, fold);
    var readLabels = Object.assign({}, toolbar, fold, {
      window: function (shown, total) { return zh ? "显示 " + shown + " / " + total + " 行" : shown + " of " + total + " lines"; },
    });
    var markdownLabels = { code: { copyLabel: fold.copy, copiedLabel: fold.copied, toolbarLabels: toolbar }, footnotes: zh ? "脚注" : "Footnotes" };

    var statusText = {
      running: zh ? "运行中" : "running",
      ok: zh ? "完成" : "done",
      error: zh ? "出错" : "error",
      denied: zh ? "已拒绝" : "denied",
      interrupted: zh ? "已中断" : "interrupted",
    };
    var statusColor = { running: "#b7791f", ok: "#2f855a", error: "#c53030", denied: "#c53030", interrupted: "#718096" };

    // ---- rendering ---------------------------------------------------------------

    var Fallback = (function () {
      function Boundary(props) { react.Component.call(this, props); this.state = { failed: false }; }
      Boundary.prototype = Object.create(react.Component.prototype);
      Boundary.prototype.constructor = Boundary;
      Boundary.getDerivedStateFromError = function () { return { failed: true }; };
      Boundary.prototype.render = function () {
        return this.state.failed ? h("pre", { style: preStyle }, this.props.text || "") : this.props.children;
      };
      return Boundary;
    })();

    var preStyle = {
      margin: 0, padding: "8px 10px", fontSize: "12px", lineHeight: 1.5,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "320px", overflow: "auto",
    };

    function safe(component, props, fallbackText) {
      if (!primitives || typeof primitives[component] !== "function" && typeof primitives[component] !== "object") {
        return h("pre", { style: preStyle }, fallbackText || "");
      }
      return h(Fallback, { text: fallbackText }, h(primitives[component], props));
    }

    function readLines(output) {
      if (!output) return null;
      var lines = [];
      var rows = output.split("\n");
      for (var i = 0; i < rows.length; i++) {
        var m = /^\s*(\d+)[→\t](.*)$/.exec(rows[i]);
        if (!m) { if (rows[i].trim() === "" && i === rows.length - 1) continue; return null; }
        lines.push({ number: Number(m[1]), text: m[2] });
      }
      return lines.length > 0 ? lines : null;
    }

    function Header(props) {
      var d = props.data;
      return h("div", {
        style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", padding: "2px 0", minWidth: 0 },
      },
        h("span", {
          style: { width: "7px", height: "7px", borderRadius: "50%", flex: "none", background: statusColor[d.status] || "#718096" },
        }),
        h("span", { style: { fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: d.title }, d.title),
        d.status === "ok" || d.status === "running" ? null : h("span", {
          style: { marginLeft: "auto", fontSize: "11px", padding: "0 8px", borderRadius: "999px", color: "#fff", background: statusColor[d.status] },
        }, statusText[d.status] || d.status));
    }

    function ToolBody(props) {
      var d = props.data;
      var running = d.status === "running";
      if (d.card === "terminal") {
        // Claude Code reports a failing command as an "Exit code N" first line.
        var output = d.output;
        var exitCode = running ? undefined : (d.status === "ok" ? 0 : null);
        var exit = output ? /^Exit code (\d+)\r?\n?/.exec(output) : null;
        if (exit) { exitCode = Number(exit[1]); output = output.slice(exit[0].length); }
        return safe("TerminalBlock", {
          command: d.command || "", output: output, running: running,
          exitCode: exitCode, labels: terminalLabels,
        }, "$ " + (d.command || "") + (d.output ? "\n" + d.output : ""));
      }
      if (d.card === "diff" && Array.isArray(d.diffs) && d.diffs.length > 0) {
        var diffText = d.diffs.map(function (x) { return x.path + "\n- " + (x.oldText || "") + "\n+ " + x.newText; }).join("\n\n");
        var diff = safe("DiffBlock", { diffs: d.diffs.slice(), labels: diffLabels }, diffText);
        if (d.status === "ok" || running || !d.output) return diff;
        return h("div", null, diff, h("pre", { style: preStyle }, d.output));
      }
      if (d.card === "read") {
        var lines = readLines(d.output);
        if (lines) {
          return safe("ReadBlock", {
            label: d.path, lines: lines, totalLines: lines[lines.length - 1].number, labels: readLabels,
          }, d.output);
        }
      }
      var parts = [];
      if (d.input) parts.push(h("pre", { key: "in", style: Object.assign({}, preStyle, { opacity: 0.75 }) }, d.input));
      if (d.output) parts.push(h("pre", { key: "out", style: preStyle }, d.output));
      if (parts.length === 0) return null;
      return h("details", { open: d.status === "error" || d.status === "denied" },
        h("summary", { style: { cursor: "pointer", fontSize: "12px", opacity: 0.7 } }, zh ? "详情" : "Details"),
        parts);
    }

    function Note(props) {
      var d = props.data;
      if (d.kind === "thinking") {
        return h("details", { style: { fontSize: "12px", opacity: 0.75 } },
          h("summary", { style: { cursor: "pointer" } }, zh ? "思考" : "Thinking"),
          h("div", { style: { whiteSpace: "pre-wrap", padding: "4px 0 0 12px" } }, d.text));
      }
      return safe("MarkdownText", { text: d.text, labels: markdownLabels, variant: "compact" }, d.text);
    }

    function NodeView(props) {
      var d = props.node.data;
      if (d.kind === "grant") {
        return h("div", { "data-agents-activity": "grant", style: { margin: "2px 0", fontSize: "12px", opacity: 0.65 } },
          (zh ? "本会话始终允许：" : "Always allowed in this session: ") + d.rules.join(", "));
      }
      var nested = typeof d.parent === "string";
      var body = d.kind === "tool"
        ? h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } }, h(Header, { data: d }), h(ToolBody, { data: d }))
        : h(Note, { data: d });
      return h("div", {
        "data-agents-activity": d.kind === "tool" ? d.card : d.kind,
        "data-agents-status": d.status,
        style: Object.assign({ margin: "4px 0" }, nested ? { marginLeft: "14px", paddingLeft: "10px", borderLeft: "2px solid rgba(127,127,127,.3)" } : {}),
      }, body);
    }

    function apply(ctx) {
      ctx.effect(function () { return ctx.uiConversation.events.register(definition); }, "agents-plugin-dsh: activity definition");
      ctx.slots.inject("conversation.chat.node", function () {
        return ctx.slots.register({ name: "conversation.chat.node", key: KIND }, NodeView);
      });
    }

    exports.name = "agents-plugin-dsh-ui";
    exports.apply = apply;
    // Cordis service names (package names belong in package.json dsh.client.inject).
    exports.inject = ["uiConversation", "slots"];
    return module.exports;
  },
});
