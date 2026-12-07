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
        // Agent session bookkeeping for continuing stopped runs; nothing to draw.
        if (d.kind === "session") return null;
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
    var verbText = {
      run: zh ? "运行" : "Run", read: zh ? "读取" : "Read", edit: zh ? "编辑" : "Edit", write: zh ? "写入" : "Write",
      search: zh ? "搜索" : "Search", web: zh ? "网页" : "Web", agent: zh ? "子代理" : "Agent", todos: zh ? "待办" : "Todos",
      image: zh ? "图片" : "Image",
    };
    var ioText = { input: zh ? "输入" : "Input", output: zh ? "输出" : "Output" };

    // ---- styles ------------------------------------------------------------------

    // Mirrors the harness tool row (dsh-client-ui-tool) through the app's public theme
    // variables, so cards follow light/dark themes and font scaling like built-in ones.
    var DELTA = "var(--dsh-content-font-delta,0px)";
    // Narration between tool runs is clamped to about four lines until expanded.
    var NOTE_MAX_HEIGHT = 96;
    var CSS = [
      ".apd-card{display:flex;flex-direction:column;min-width:0}",
      ".apd-row{display:flex;align-items:center;min-width:0;height:calc(24px + " + DELTA + ");color:var(--dsw-alias-label-tertiary)}",
      ".apd-row[data-expandable]{cursor:pointer}",
      ".apd-row:hover{color:var(--dsw-alias-label-secondary)}",
      ".apd-row:focus-visible{outline:1px solid var(--dsw-alias-border-l4);outline-offset:2px;border-radius:4px}",
      ".apd-leading{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;margin-right:6px;"
        + "width:calc(16px + " + DELTA + ");height:calc(16px + " + DELTA + ");color:inherit}",
      ".apd-leading svg{width:calc(14px + " + DELTA + ");height:calc(14px + " + DELTA + ")}",
      ".apd-icon{display:inline-flex;transition:opacity .1s}",
      ".apd-chevron{position:absolute;inset:0;margin:auto;opacity:0;transition:opacity .1s}",
      ".apd-row[data-expandable]:hover .apd-icon{opacity:0}",
      ".apd-row[data-expandable]:hover .apd-chevron,.apd-row[aria-expanded=true] .apd-chevron{opacity:1}",
      ".apd-row[aria-expanded=true] .apd-icon{opacity:0}",
      ".apd-title,.apd-summary{font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + " + DELTA + ")}",
      ".apd-title{flex:none}",
      ".apd-sep{flex:none;width:2px;height:2px;margin:0 8px;border-radius:1px;background:var(--dsw-alias-label-caption)}",
      ".apd-summary{flex:auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}",
      ".apd-row[data-state=error] .apd-summary,.apd-row[data-state=denied] .apd-summary{color:var(--dsw-alias-state-error-primary)}",
      ".apd-row[data-state=interrupted] .apd-summary{color:var(--dsw-alias-state-warn-label)}",
      ".apd-badge{flex:none;display:inline-flex;align-items:center;gap:5px;margin-left:8px}",
      ".apd-badge-plain{padding:0 8px;border-radius:999px;font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);"
        + "background:var(--dsw-alias-interactive-bg-hover-solid)}",
      ".apd-dot{flex:none;width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-state-error-primary)}",
      ".apd-body{display:flex;flex-direction:column;gap:4px;margin:4px 0 4px 4px;min-width:0}",
      ".apd-terminal{--dsl-terminal-font:var(--dsw-font-markdown-code-block-small);--dsl-terminal-line-height:18px;"
        + "--dsl-terminal-output-max-height:224px;--dsl-terminal-command-whitespace:pre-wrap;border:.5px solid var(--dsw-alias-border-l1)}",
      ".apd-io{display:flex;flex-direction:column;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,8px);"
        + "background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}",
      ".apd-io-section{display:grid;grid-template-columns:max-content 1fr;align-items:baseline;column-gap:14px;max-height:150px;"
        + "padding:12px 16px;overflow-y:auto}",
      ".apd-io-label{position:sticky;top:0;align-self:start;color:var(--dsw-alias-label-caption)}",
      ".apd-io-text{min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}",
      ".apd-io-text[data-error]{color:var(--dsw-alias-state-error-primary)}",
      ".apd-io-divider{flex:none;height:.5px;background:var(--dsw-alias-border-l2)}",
      ".apd-nested{margin-left:7px;padding-left:12px;border-left:.5px solid var(--dsw-alias-border-l2)}",
      ".apd-thinking summary{cursor:pointer;list-style:none;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-tertiary)}",
      ".apd-thinking summary:hover{color:var(--dsw-alias-label-secondary)}",
      ".apd-thinking-text{white-space:pre-wrap;padding:4px 0 0 12px;font-size:12px;color:var(--dsw-alias-label-tertiary)}",
      ".apd-grant{margin:2px 0;font-size:12px;color:var(--dsw-alias-label-caption)}",
      // A left rule sets narration apart from the tool rows around it.
      ".apd-note{display:flex;flex-direction:column;align-items:flex-start;min-width:0;padding-left:10px;"
        + "border-left:2px solid var(--dsw-alias-border-l2)}",
      ".apd-note-body{align-self:stretch;min-width:0}",
      ".apd-note[data-clamped] .apd-note-body{max-height:" + NOTE_MAX_HEIGHT + "px;overflow:hidden;"
        + "-webkit-mask-image:linear-gradient(to bottom,#000 55%,transparent);mask-image:linear-gradient(to bottom,#000 55%,transparent)}",
      ".apd-note-toggle{border:0;padding:0;margin-top:2px;background:none;cursor:pointer;font-size:12px;line-height:18px;"
        + "color:var(--dsw-alias-label-tertiary)}",
      ".apd-note-toggle:hover{color:var(--dsw-alias-label-secondary)}",
    ].join("\n");
    var STYLE_ID = "agents-plugin-dsh-style";

    function installStyle() {
      if (typeof document === "undefined") return function () {};
      var element = document.getElementById(STYLE_ID);
      if (!element) {
        element = document.createElement("style");
        element.id = STYLE_ID;
        document.head.appendChild(element);
      }
      element.textContent = CSS;
      return function () { if (element.parentNode) element.parentNode.removeChild(element); };
    }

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

    /** A harness primitive by name, or null when this app build lacks it. */
    function primitive(name) {
      var component = primitives && primitives[name];
      return typeof component === "function" || (component !== null && typeof component === "object") ? component : null;
    }

    function icon(name) {
      var component = primitive(name);
      return component ? h(component, { size: 14 }) : null;
    }

    // ---- tool row ----------------------------------------------------------------

    /** Built-in verb and icon for a card, or null to keep the agent's own label. */
    function verbOf(d) {
      if (d.card === "terminal") return { text: verbText.run, icon: "IconApiOutlineRegular" };
      if (d.card === "read") return { text: verbText.read, icon: "IconBrowseOutlineRegular" };
      if (d.card === "diff") return { text: d.tool === "Write" ? verbText.write : verbText.edit, icon: "IconEditOutlineRegular" };
      switch (d.tool) {
        case "Grep": case "Glob": return { text: verbText.search, icon: "IconSearchOutlineRegular" };
        case "WebFetch": case "WebSearch": return { text: verbText.web, icon: "IconGlobeOutlineRegular" };
        case "Task": case "Agent": return { text: verbText.agent, icon: "IconUsersOutlineRegular" };
        case "TodoWrite": return { text: verbText.todos, icon: "IconChecklistOutlineRegular" };
        case "ViewImage": case "ImageGeneration": return { text: verbText.image, icon: "IconBrowseOutlineRegular" };
        case "Edit": return { text: verbText.edit, icon: "IconEditOutlineRegular" };
        default: return null;
      }
    }

    /**
     * Split a record title ("Shell · npm test", "github · issue", "List files") into
     * the row's short label and its summary.
     */
    function rowText(d) {
      var title = d.title || d.tool || "";
      var cut = title.indexOf(" · ");
      var verb = verbOf(d);
      if (verb) {
        // A Bash description replaces the "Shell · command" title; keep it whole.
        var described = cut < 0 || (d.card === "terminal" && title.slice(0, cut) !== d.tool);
        return { label: verb.text, summary: described ? title : title.slice(cut + 3), icon: verb.icon };
      }
      if (cut < 0) return { label: title, summary: "", icon: "IconCodeOutlineRegular" };
      return { label: title.slice(0, cut), summary: title.slice(cut + 3), icon: "IconCodeOutlineRegular" };
    }

    /** Claude Code and Codex report a failing command as an "Exit code N" first line. */
    function splitExit(output) {
      var exit = output ? /^Exit code (-?\d+)\r?\n?/.exec(output) : null;
      return exit ? { code: Number(exit[1]), output: output.slice(exit[0].length) } : { code: undefined, output: output };
    }

    function Badge(props) {
      var Tag = primitive("Tag");
      var dot = props.dot ? h("span", { className: "apd-dot", "aria-hidden": true }) : null;
      return Tag
        ? h(Fallback, { text: props.label }, h(Tag, { tone: "neutral", className: "apd-badge" }, dot, props.label))
        : h("span", { className: "apd-badge apd-badge-plain" }, dot, props.label);
    }

    function Shimmer(props) {
      var TextShimmer = primitive("TextShimmer");
      if (!TextShimmer || !props.active) return props.children;
      return h(Fallback, { text: props.children }, h(TextShimmer, { active: true }, props.children));
    }

    function ToolRow(props) {
      var d = props.data;
      var expandedState = react.useState(false);
      var expanded = expandedState[0];
      var setExpanded = expandedState[1];
      var running = d.status === "running";
      var text = rowText(d);
      var exit = d.card === "terminal" ? splitExit(d.output) : { code: undefined, output: d.output };
      var badge = exit.code !== undefined && exit.code !== 0
        ? h(Badge, { label: terminalLabels.exitCode(exit.code), dot: true })
        : d.status === "denied" || d.status === "interrupted" || (d.status === "error" && d.card !== "terminal")
          ? h(Badge, { label: statusText[d.status] || d.status })
          : null;
      var expandable = hasBody(d);
      var open = expanded && expandable;
      function toggle() { if (expandable) setExpanded(function (value) { return !value; }); }
      function onKeyDown(event) {
        if (!expandable || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        toggle();
      }
      var leading = h("span", { className: "apd-leading" },
        h("span", { className: "apd-icon" }, icon(text.icon)),
        expandable ? h("span", { className: "apd-chevron" }, icon(open ? "IconChevronUpOutlineRegular" : "IconChevronDownOutlineRegular")) : null);
      return h("div", { className: "apd-card" },
        h("div", {
          className: "apd-row", "data-state": d.status, "data-expandable": expandable || undefined,
          role: expandable ? "button" : undefined, tabIndex: expandable ? 0 : undefined,
          "aria-expanded": expandable ? open : undefined, onClick: toggle, onKeyDown: onKeyDown,
          title: d.title,
        },
          leading,
          h("span", { className: "apd-title" }, h(Shimmer, { active: running }, text.label)),
          text.summary ? h("span", { className: "apd-sep", "aria-hidden": true }) : null,
          text.summary ? h("span", { className: "apd-summary" }, h(Shimmer, { active: running }, text.summary)) : null,
          badge),
        open ? h("div", { className: "apd-body" }, h(ToolBody, { data: d, exit: exit })) : null);
    }

    function hasBody(d) {
      if (d.card === "terminal") return true;
      if (d.card === "diff" && Array.isArray(d.diffs) && d.diffs.length > 0) return true;
      return Boolean(d.input || d.output);
    }

    /** Input/output panel shaped like the built-in generic tool body. */
    function IoCard(props) {
      var sections = [];
      if (props.input) {
        sections.push(h("div", { key: "in", className: "apd-io-section" },
          h("span", { className: "apd-io-label" }, ioText.input), h("span", { className: "apd-io-text" }, props.input)));
      }
      if (props.input && props.output) sections.push(h("span", { key: "divider", className: "apd-io-divider", "aria-hidden": true }));
      if (props.output) {
        sections.push(h("div", { key: "out", className: "apd-io-section" },
          h("span", { className: "apd-io-label" }, ioText.output),
          h("span", { className: "apd-io-text", "data-error": props.error || undefined }, props.output)));
      }
      return sections.length === 0 ? null : h("div", { className: "apd-io" }, sections);
    }

    function ToolBody(props) {
      var d = props.data;
      var running = d.status === "running";
      var failed = d.status === "error" || d.status === "denied";
      if (d.card === "terminal") {
        var exitCode = props.exit.code !== undefined ? props.exit.code : running ? undefined : (d.status === "ok" ? 0 : null);
        return safe("TerminalBlock", {
          command: d.command || "", output: props.exit.output, running: running, exitCode: exitCode,
          maxLines: Infinity, runStateDot: false, className: "apd-terminal", labels: terminalLabels,
        }, "$ " + (d.command || "") + (d.output ? "\n" + d.output : ""));
      }
      if (d.card === "diff" && Array.isArray(d.diffs) && d.diffs.length > 0) {
        var diffText = d.diffs.map(function (x) { return x.path + "\n- " + (x.oldText || "") + "\n+ " + x.newText; }).join("\n\n");
        var diff = safe("DiffBlock", { diffs: d.diffs.slice(), labels: diffLabels }, diffText);
        if (d.status === "ok" || running || !d.output) return diff;
        return h(react.Fragment, null, diff, h(IoCard, { output: d.output, error: failed }));
      }
      if (d.card === "read") {
        var lines = readLines(d.output);
        if (lines) {
          return safe("ReadBlock", {
            label: d.path, lines: lines, totalLines: lines[lines.length - 1].number, labels: readLabels,
          }, d.output);
        }
      }
      return h(IoCard, { input: d.input, output: d.output, error: failed });
    }

    function Note(props) {
      var d = props.data;
      if (d.kind === "thinking") {
        return h("details", { className: "apd-thinking" },
          h("summary", null, zh ? "思考" : "Thinking"),
          h("div", { className: "apd-thinking-text" }, d.text));
      }
      return h(ClampedNote, { text: d.text });
    }

    /** Agent narration: process detail, so long notes stay short until the user asks. */
    function ClampedNote(props) {
      var bodyRef = react.useRef(null);
      var expandedState = react.useState(false);
      var expanded = expandedState[0];
      var setExpanded = expandedState[1];
      var overflowState = react.useState(false);
      var overflowing = overflowState[0];
      var setOverflowing = overflowState[1];
      // Measure while clamped; streamed notes grow, so re-measure on every text change.
      react.useLayoutEffect(function () {
        var element = bodyRef.current;
        if (element && !expanded) setOverflowing(element.scrollHeight > NOTE_MAX_HEIGHT + 4);
      }, [props.text, expanded]);
      return h("div", { className: "apd-note", "data-clamped": overflowing && !expanded ? true : undefined },
        h("div", { ref: bodyRef, className: "apd-note-body" },
          safe("MarkdownText", { text: props.text, labels: markdownLabels, variant: "compact" }, props.text)),
        overflowing ? h("button", {
          type: "button", className: "apd-note-toggle", "aria-expanded": expanded,
          onClick: function () { setExpanded(function (value) { return !value; }); },
        }, expanded ? fold.collapse : (zh ? "展开全文" : "Show more")) : null);
    }

    function NodeView(props) {
      var d = props.node.data;
      if (d.kind === "grant") {
        return h("div", { "data-agents-activity": "grant", className: "apd-grant" },
          (zh ? "本会话始终允许：" : "Always allowed in this session: ") + d.rules.join(", "));
      }
      var nested = typeof d.parent === "string";
      var body = d.kind === "tool" ? h(ToolRow, { data: d }) : h(Note, { data: d });
      return h("div", {
        "data-agents-activity": d.kind === "tool" ? d.card : d.kind,
        "data-agents-status": d.status,
        className: nested ? "apd-nested" : undefined,
        style: { margin: d.kind === "tool" ? "0" : d.kind === "text" ? "8px 0" : "4px 0" },
      }, body);
    }

    function apply(ctx) {
      ctx.effect(installStyle, "agents-plugin-dsh: card styles");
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
