#!/usr/bin/env python3
"""LightningAgent 命令行（社区版）：OpenAI 兼容 chat-completions 的对话循环 + 工具调用（function calling）。

    export LIGHTNINGPHI_API_BASE=https://<host>/v1  LIGHTNINGPHI_API_KEY=...  LIGHTNINGPHI_MODEL=<model>
    python3 scripts/agent/lightning_agent.py --once "Generate a 4-channel stagger sequencer ..." --yes
    python3 scripts/agent/lightning_agent.py                      # interactive

只用标准库（urllib）。密钥与模型名由用户自带，缺任何一项都明确失败，不给假回答。
工具 = scripts/common/stage_tools.py 的环节工具（含注册表环节 sequencer 的 run_sequencer，见 agent_tools.py）；不执行任意 shell。
会话（消息与工具调用）写 jsonl：<工作区>/agent/<会话号>.jsonl；日志里没有密钥。
退出码：0 得到最终回答；2 配置错误（缺密钥 / 模型 / 端点）；3 超时；4 超过最大轮数；5 端点或网络错误；130 用户中断。
"""
import argparse
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import agent_tools as AT  # noqa: E402

ENV_BASE, ENV_KEY, ENV_MODEL, ENV_WORKSPACE = "LIGHTNINGPHI_API_BASE", "LIGHTNINGPHI_API_KEY", "LIGHTNINGPHI_MODEL", "LIGHTNINGPHI_WORKSPACE"
PROMPT_PATH = os.path.join(HERE, "prompts", "base.md")
REF_RE = re.compile(r"~\{([A-Za-z0-9_]+)\}")
THINK_RE = re.compile(r"<think>.*?</think>\s*", re.S)
MAX_TURNS_DEFAULT = 30
REQUEST_TIMEOUT_DEFAULT = 180.0
TOTAL_TIMEOUT_DEFAULT = 1800.0

EXIT_OK, EXIT_CONFIG, EXIT_TIMEOUT, EXIT_MAX_TURNS, EXIT_API, EXIT_INTERRUPT = 0, 2, 3, 4, 5, 130


class AgentError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code, self.message = code, message


def prompt_refs(text):
    """提示词里的工具引用 ~{名字}（顺序去重）。"""
    seen = []
    for m in REF_RE.finditer(text):
        if m.group(1) not in seen:
            seen.append(m.group(1))
    return seen


def load_prompt(path=PROMPT_PATH):
    with open(path, encoding="utf-8") as f:
        return REF_RE.sub(lambda m: m.group(1), f.read())


# ---------------------------------------------------------------- 端点
class ChatClient:
    """最小的 OpenAI 兼容 chat-completions 客户端（POST <base>/chat/completions）。"""

    def __init__(self, base, key, model, timeout=REQUEST_TIMEOUT_DEFAULT):
        self.url = base.rstrip("/") + "/chat/completions"
        self.key, self.model, self.timeout = key, model, timeout

    def complete(self, messages, tools, timeout=None):
        body = {"model": self.model, "messages": messages, "stream": False}
        if tools:
            body["tools"], body["tool_choice"] = tools, "auto"
        req = urllib.request.Request(self.url, data=json.dumps(body).encode("utf-8"), method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.key})
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                data = json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read(2000).decode("utf-8", "replace") if hasattr(e, "read") else ""
            raise AgentError("api_http_%d" % e.code, "The endpoint answered HTTP %d: %s" % (e.code, detail.strip()[:500]))
        except (socket.timeout, TimeoutError):
            raise AgentError("timeout", "The endpoint did not answer within %.0f s" % (timeout or self.timeout))
        except urllib.error.URLError as e:
            if isinstance(e.reason, (socket.timeout, TimeoutError)):
                raise AgentError("timeout", "The endpoint did not answer within %.0f s" % (timeout or self.timeout))
            raise AgentError("api_unreachable", "Cannot reach %s: %s" % (self.url, e.reason))
        except ValueError:
            raise AgentError("api_bad_response", "The endpoint did not return JSON")
        try:
            msg = data["choices"][0]["message"]
        except (KeyError, IndexError, TypeError):
            raise AgentError("api_bad_response", "No choices[0].message in the response: %s" % json.dumps(data)[:300])
        if not isinstance(msg, dict):
            raise AgentError("api_bad_response", "choices[0].message is not an object")
        return msg


# ---------------------------------------------------------------- 会话
class Session:
    def __init__(self, client, tools, system, log_path, approve=None, max_turns=MAX_TURNS_DEFAULT, total_timeout=TOTAL_TIMEOUT_DEFAULT, out=None):
        self.client, self.tools, self.max_turns, self.total_timeout = client, tools, max_turns, total_timeout
        self.approve, self.out = approve, out
        self.messages = [{"role": "system", "content": system}]
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        self.log_path = log_path
        self._log = open(log_path, "a", encoding="utf-8")

    def log(self, kind, **kw):
        self._log.write(json.dumps({"t": round(time.time(), 3), "event": kind, **kw}, ensure_ascii=False, default=str) + "\n")
        self._log.flush()

    def close(self):
        self._log.close()

    def _say(self, text):
        print(text, file=self.out or sys.stderr, flush=True)

    def _execute(self, name, args):
        """工具调用：非只读工具先要批准。批准被拒 / 无法询问时不执行，把原因交给模型。"""
        ro = self.tools.is_read_only(name)
        if ro is False and not (self.approve and self.approve(name, args)):
            return {"ok": False, "error": {"code": "approval_denied", "message": "The user did not approve running %s (or no approval was possible in this mode). Nothing was started. Do not retry; tell the user what you wanted to run and why." % name}}
        return self.tools.call(name, args)

    def ask(self, user_text):
        """一轮用户输入 -> 最终回答文本。工具调用循环直到模型不再调工具；超时 / 超轮数抛 AgentError。"""
        t0 = time.time()
        self.messages.append({"role": "user", "content": user_text})
        self.log("user", content=user_text)
        for turn in range(1, self.max_turns + 1):
            left = self.total_timeout - (time.time() - t0)
            if left <= 0:
                raise AgentError("timeout", "Total time limit of %.0f s reached" % self.total_timeout)
            msg = self.client.complete(self.messages, self.tools.openai_tools(), timeout=min(self.client.timeout, left))
            calls = msg.get("tool_calls") or []
            entry = {"role": "assistant", "content": msg.get("content") or ""}
            if calls:
                entry["tool_calls"] = calls
            self.messages.append(entry)
            self.log("assistant", turn=turn, content=entry["content"], tool_calls=calls)
            if not calls:
                return THINK_RE.sub("", entry["content"]).strip()
            for i, c in enumerate(calls):
                fn = (c.get("function") or {}) if isinstance(c, dict) else {}
                name, raw = fn.get("name") or "", fn.get("arguments")
                cid = (c.get("id") if isinstance(c, dict) else None) or "call_%d_%d" % (turn, i)
                try:
                    args = raw if isinstance(raw, dict) else json.loads(raw) if raw not in (None, "") else {}
                    res = self._execute(name, args)
                except ValueError:
                    args, res = raw, {"ok": False, "error": {"code": "invalid_arguments", "message": "Tool arguments are not valid JSON."}}
                self._say("[tool] %s %s -> %s" % (name, json.dumps(args, ensure_ascii=False)[:200], "ok" if res.get("ok") else "failed: " + str((res.get("error") or {}).get("code"))))
                self.log("tool", turn=turn, id=cid, name=name, args=args, result=res)
                self.messages.append({"role": "tool", "tool_call_id": cid, "content": AT.render_result(res)})
        raise AgentError("max_turns", "Stopped after %d model turns without a final answer" % self.max_turns)


# ---------------------------------------------------------------- 命令行
def make_approver(auto_yes, stdin=None, out=sys.stderr):
    """--yes 全批；否则交互终端上逐次问；没有终端（--once 管道里）一律拒绝。"""
    stdin = stdin or sys.stdin
    if auto_yes:
        return lambda name, args: True
    if not stdin.isatty():
        return lambda name, args: False

    def ask(name, args):
        print("Approve running %s %s ? [y/N] " % (name, json.dumps(args, ensure_ascii=False)[:300]), end="", file=out, flush=True)
        return stdin.readline().strip().lower() in ("y", "yes")
    return ask


def config_from_env(env=os.environ, base=None, model=None):
    miss = []
    base = base or env.get(ENV_BASE)
    key = env.get(ENV_KEY)
    model = model or env.get(ENV_MODEL)
    for v, n in ((base, ENV_BASE), (key, ENV_KEY), (model, ENV_MODEL)):
        if not v:
            miss.append(n)
    if miss:
        raise AgentError("not_configured", "Not configured: set %s. This agent needs your own OpenAI-compatible endpoint, API key and model name; it does not answer without a model." % ", ".join(miss))
    if not re.match(r"^https?://", base):
        raise AgentError("not_configured", "%s must start with http:// or https://" % ENV_BASE)
    return base, key, model


def main(argv=None, env=None, stdin=None):
    env = os.environ if env is None else env
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", metavar="TASK", help="non-interactive: run one task, print the final answer, exit")
    ap.add_argument("--yes", action="store_true", help="approve every stage run without asking (needed for --once with no terminal)")
    ap.add_argument("--workspace", help="absolute workspace directory (default $%s or ./lightningphi-workspace); runs go to <workspace>/runs/" % ENV_WORKSPACE)
    ap.add_argument("--api-base", help="override $%s" % ENV_BASE)
    ap.add_argument("--model", help="override $%s" % ENV_MODEL)
    ap.add_argument("--max-turns", type=int, default=MAX_TURNS_DEFAULT, help="max model calls per user message (default %(default)s)")
    ap.add_argument("--request-timeout", type=float, default=REQUEST_TIMEOUT_DEFAULT, help="seconds per model call (default %(default)s)")
    ap.add_argument("--timeout", type=float, default=TOTAL_TIMEOUT_DEFAULT, help="seconds per user message in total (default %(default)s)")
    ap.add_argument("--log", help="jsonl session log (default <workspace>/agent/<session>.jsonl)")
    a = ap.parse_args(argv)
    try:
        base, key, model = config_from_env(env, a.api_base, a.model)
    except AgentError as e:
        print("error: " + e.message, file=sys.stderr)
        return EXIT_CONFIG
    if a.max_turns < 1 or a.request_timeout <= 0 or a.timeout <= 0:
        print("error: --max-turns, --request-timeout and --timeout must be positive", file=sys.stderr)
        return EXIT_CONFIG
    ws = os.path.abspath(a.workspace or env.get(ENV_WORKSPACE) or "lightningphi-workspace")
    try:
        tools = AT.AgentTools(ws)
        system = load_prompt()
    except (OSError, ValueError) as e:
        print("error: cannot start: %s" % e, file=sys.stderr)
        return EXIT_CONFIG
    sid = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-%d" % os.getpid()
    log_path = os.path.abspath(a.log) if a.log else os.path.join(ws, "agent", sid + ".jsonl")
    stdin = stdin or sys.stdin
    sess = Session(ChatClient(base, key, model, a.request_timeout), tools, system, log_path, approve=make_approver(a.yes, stdin),
                   max_turns=a.max_turns, total_timeout=a.timeout)
    sess.log("session_start", model=model, api_base=base, workspace=ws, tools=tools.names(), max_turns=a.max_turns, once=bool(a.once))
    print("workspace: %s\nlog: %s" % (ws, log_path), file=sys.stderr)
    code = EXIT_OK
    try:
        if a.once:
            code = _turn(sess, a.once)
        else:
            print("LightningAgent (model %s). Empty line or /exit to quit." % model, file=sys.stderr)
            while True:
                try:
                    print("> ", end="", file=sys.stderr, flush=True)
                    line = stdin.readline()
                except KeyboardInterrupt:
                    code = EXIT_INTERRUPT
                    break
                if not line or not line.strip() or line.strip() == "/exit":
                    break
                code = _turn(sess, line.strip())
                if code != EXIT_OK:
                    break
    except KeyboardInterrupt:
        code = EXIT_INTERRUPT
    finally:
        sess.log("session_end", exit_code=code)
        sess.close()
    return code


_EXIT_BY_CODE = {"timeout": EXIT_TIMEOUT, "max_turns": EXIT_MAX_TURNS}


def _turn(sess, text):
    try:
        answer = sess.ask(text)
    except AgentError as e:
        sess.log("error", code=e.code, message=e.message)
        print("error [%s]: %s" % (e.code, e.message), file=sys.stderr)
        return _EXIT_BY_CODE.get(e.code, EXIT_API)
    print(answer if answer else "(the model returned an empty answer)")
    return EXIT_OK if answer else EXIT_API


if __name__ == "__main__":
    sys.exit(main())
