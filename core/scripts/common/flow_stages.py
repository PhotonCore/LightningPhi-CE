#!/usr/bin/env python3
"""环节注册表 scripts/common/flow-stages.json 的读取、校验与渲染（docs/mlir/03-layout.md §11.6）。

注册表是「有哪些环节、怎么启动、依赖谁、跑在哪」的唯一来源（A1）：flow.py 的 STAGES 由它派生，
手动按顺序跑的命令清单由 `--markdown` 渲染，UI 读同一份文件。它不执行任何环节。

    python3 scripts/common/flow_stages.py              # 校验并列出
    python3 scripts/common/flow_stages.py --markdown   # 渲染手动命令清单（嵌在 03-layout.md §11.6）
    python3 scripts/common/flow_stages.py --capabilities   # 渲染环节的输入 / 输出 / 产物清单（JSON）
    python3 scripts/common/flow_stages.py --remote-only    # 列出明确仅远程的环节（JSON；发布门禁读它）

`env` 是执行类别（local / container / slurm），不是执行位置：位置由执行后端设置决定；各类别的含义是顶层 `envs` 表（docs/deployment/container-images.md G4），
用 `env_class` / `stage_env_class` 读。
环节可带可选 `backends`（缺省 `["local","remote"]`；`["remote"]` = 明确仅远程，必带 `remote_only_reason` 与 `remote_only_issue`，container-images.md §6.5）：
本地后端上启动这类环节由 `stage_run` 拒绝并给出说明性错误，发布门禁（`release_tools/cli.py remote-only`）列出它们。

环节可带可选的 `params_schema`（设计点参数白名单）：规则的唯一说明是 epda-ui 仓库的 docs/flow-params-schema.md
，本文件的 `parse_params_schema` / `render_params` 是同一份规则的 Python 口径，两端各自校验、不各写一套规则（A1）。
可选顶层键 `required_when`（条件必填）：`[{param, equals, require}]`，param 取值为 equals 时 require 里的参数必给。
"""
import argparse
import json
import math
import os
import re
import shlex
import string
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "flow-stages.json")

SCHEMA = 1
DOMAINS = ("digital", "photonic", "analog")
#: env 是执行类别，不是执行位置（docs/deployment/container-images.md G4 / §6）：位置由执行后端设置决定；
#: 各类别的含义（是否经后端、是否要批准、落在哪类镜像）是顶层 `envs` 表，调用方读 `env_class`，不各自写死 "slurm 要批准"（A1）
ENVS = ("local", "container", "slurm")
#: 别名 -> 表内名字：`cluster`（远程集群）与 `slurm` 等价，两种写法长期接受（设计稿 §10）
ENV_ALIASES = {"cluster": "slurm"}
ENV_KEYS = ("label", "backend", "approval", "image_role", "description")
#: 环节落点镜像的角色：agent = 发起方自己的镜像（epda-agent），tool = 工具镜像 U（epda-tool-*）；镜像侧在 release/inventory.src.json 的 stage_role
IMAGE_ROLES = ("agent", "tool")
PLACEHOLDERS = {"run"}
#: 命令脚本不在安装 / 发布包里：integrity 第 2 项的发现类别，release/integrity_exceptions.json 按它登记例外，tool_service 按它取 issue 号
MISSING_TARGET_KIND = "command-not-in-payload"
REQUIRED = ("id", "domain", "label", "command", "requires", "env", "needs_design", "produces", "inputs", "outputs")
#: archs / default 是数字环节才有的可选项：flow.py 的 TPU_STAGES / DEFAULT_STAGES 由它们派生；
#: pdk 是环节只接受的 PDK 名列表（非空字符串数组）：芯片的 PDK 不在其中，预检拒绝并说明原因（runlog.Stage.begin → process_check.pdk_refusal）；
#: expected_s 是典型耗时（秒，正数），只写有实测依据的环节，UI / agent 用它决定等多久；
#: expected_peak_gb 是本环节运行目录的磁盘峰值（GB，正数），同样只写有实测依据的：本地后端起跑前拿它跟剩余配额比（§6.4 规则 4），缺则按作业配额检查
#: backends 是本环节支持的执行后端：缺省 = ["local","remote"]（产品环节本地与远程都得能跑，container-images.md 第 5 节）；["remote"] = 明确仅远程，
#: 必带 remote_only_reason（原因）与 remote_only_issue（跟踪 issue 号），只许 env 经执行后端的环节用（§6.5）
OPTIONAL = ("after", "archs", "default", "expected_s", "expected_peak_gb", "params_schema", "backends", "remote_only_reason", "remote_only_issue", "pdk")
BACKENDS = ("local", "remote")
REASON_MAX_LENGTH = 200
ID_RE = re.compile(r"^[a-z][a-z0-9_]*$")

# ---- 环节输入 / 输出----
#: 顶层 `artifacts` 登记产物 kind（{label, origin}）；每个环节声明 `inputs`（{kind, need, param?, default_desc?}）与
#: `outputs`（{kind, file}，同一 kind 多个文件就写多条）。`from`（谁产出）不手写，由 outputs 反查；
#: `requires` / `after` 由 inputs 推导（`derive_deps`），登记表里手写的必须与推导一致。
#: origin=user：用户可以直接给（必选输入不要求有产出环节）；origin=stage：只能由环节产出。
#: `produces` 仍是旧的文件格式标签（json / npy / …），epda-ui 与多条测试在读，与这里的 kind 是两回事；去掉它要等 epda-ui 对齐。
NEEDS = ("required", "optional")
ORIGINS = ("stage", "user")
ARTIFACT_KEYS = ("label", "origin")
#: order_after（只用在可选输入）：不读它也能跑，但推荐排在产出环节之后（软序 after）
INPUT_KEYS = ("kind", "need", "param", "default_desc", "order_after")
OUTPUT_KEYS = ("kind", "file")
#: 设计点输入：needs_design 的环节必有，经 run_stage 的 design / spec 顶层参数给
DESIGN_KIND = "design_file"

# ---- params_schema（规则文档：epda-ui docs/flow-params-schema.md；TS 实现 lightningphi-ext/src/common/flow-params.ts）----
#: 工具层固定占用的 flag，环节不得声明
RESERVED_FLAGS = ("--run", "--out", "--design", "--spec", "--force", "--stages", "--container")
#: 互斥组里除 param 名外还能出现的 run_stage 顶层参数
EXCLUSIVE_TOP_LEVEL = ("design", "spec")
STRING_MAX_LENGTH = 64
CONFIG_MAX_DEPTH = 4
CONFIG_MAX_LEAVES = 64
CONFIG_MAX_BYTES = 16 * 1024
ERRORS_SHOWN = 5
_NAME_RE = re.compile(r"^[a-z][a-z0-9_]*$")
_PROP_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_KV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")
_FLAG_RE = re.compile(r"^--[a-z][a-z0-9-]*$")
_ENUM_RE = re.compile(r"^[A-Za-z0-9._/-]+$")
_PRINTABLE_RE = re.compile(r"^[\x20-\x7e]*$")
#: 纯展示字段：不进命令、不进 config、不参与校验
DISPLAY_KEYS = ("description", "label", "unit")
LABEL_MAX_LENGTH = 64
UNIT_MAX_LENGTH = 16
#: 与 flow-params.ts 的 CONTROL_RE / JS String.prototype.trim 同口径（Python 的 strip 多收 \x1c-\x1f、少收 \ufeff）
_CONTROL_RE = re.compile("[\u0000-\u001f\u007f-\u009f\u2028\u2029]")
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


class SchemaError(ValueError):
    pass


def _only(raw, allowed, where):
    for k in raw:
        if k not in allowed:
            raise SchemaError("%s: unknown key \"%s\"" % (where, k))


def _utf16_len(v):
    return len(v.encode("utf-16-le")) // 2


def _short_text(raw, key, max_len, where):
    if key not in raw:
        return
    v = raw[key]
    if not (isinstance(v, str) and v and v == v.strip(_JS_SPACE) and _utf16_len(v) <= max_len and not _CONTROL_RE.search(v)):
        raise SchemaError("%s: %s must be a non-empty string of at most %d characters without control characters or surrounding spaces"
                          % (where, key, max_len))


def _describe(raw, where):
    d = raw.get("description")
    if "description" in raw and (not isinstance(d, str) or not d or len(d) > 400):
        raise SchemaError("%s: description must be a non-empty string of at most 400 characters" % where)
    _short_text(raw, "label", LABEL_MAX_LENGTH, where)
    _short_text(raw, "unit", UNIT_MAX_LENGTH, where)


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_safe_int(v):
    return _is_num(v) and abs(v) <= 2 ** 53 - 1 and float(v).is_integer()


def _parse_leaf(raw, where, extra=()):
    if not isinstance(raw, dict):
        raise SchemaError("%s: must be an object" % where)
    _describe(raw, where)
    t = raw.get("type")
    if t in ("integer", "number"):
        _only(raw, ("type", "minimum", "maximum") + DISPLAY_KEYS + tuple(extra), where)
        lo, hi = raw.get("minimum"), raw.get("maximum")
        if not (_is_num(lo) and _is_num(hi) and math.isfinite(lo) and math.isfinite(hi) and lo <= hi):
            raise SchemaError("%s: %s needs finite minimum <= maximum" % (where, t))
        if t == "integer" and not (_is_safe_int(lo) and _is_safe_int(hi)):
            raise SchemaError("%s: integer bounds must be safe integers" % where)
        return {"type": t, "minimum": lo, "maximum": hi}
    if t == "boolean":
        _only(raw, ("type",) + DISPLAY_KEYS + tuple(extra), where)
        return {"type": "boolean"}
    if t == "string":
        _only(raw, ("type", "enum", "pattern", "maxLength") + DISPLAY_KEYS + tuple(extra), where)
        if ("enum" in raw) == ("pattern" in raw):
            raise SchemaError("%s: a string needs exactly one of enum or an anchored pattern (free text is not allowed)" % where)
        if "enum" in raw:
            if "maxLength" in raw:
                raise SchemaError("%s: maxLength is only for pattern strings" % where)
            e = raw["enum"]
            if not (isinstance(e, list) and e and all(isinstance(v, str) and _ENUM_RE.fullmatch(v) and not v.startswith("-") for v in e)):
                raise SchemaError("%s: enum must be a non-empty array of strings matching %s that do not start with \"-\""
                                  % (where, _ENUM_RE.pattern))
            return {"type": "string", "enum": list(e)}
        pat, ml = raw["pattern"], raw.get("maxLength")
        if not (isinstance(pat, str) and pat.startswith("^") and pat.endswith("$")):
            raise SchemaError("%s: pattern must be a string anchored with ^ and $" % where)
        try:
            re.compile(pat)
        except re.error:
            raise SchemaError("%s: pattern is not a valid regular expression" % where)
        if not (isinstance(ml, int) and not isinstance(ml, bool) and 1 <= ml <= STRING_MAX_LENGTH):
            raise SchemaError("%s: a pattern string needs maxLength between 1 and %d" % (where, STRING_MAX_LENGTH))
        return {"type": "string", "pattern": pat, "maxLength": ml}
    raise SchemaError("%s: type must be integer, number, boolean or string here" % where)


def _parse_props(raw, where, name_ok, each):
    if not isinstance(raw, dict) or not raw:
        raise SchemaError("%s: properties must be a non-empty object" % where)
    out = []
    for name in raw:
        if not name_ok(name) or name == "__proto__":
            raise SchemaError("%s: bad property name \"%s\"" % (where, name))
        out.append((name, each(name, "%s.%s" % (where, name))))
    return out


def _parse_node(raw, where, depth):
    if not isinstance(raw, dict):
        raise SchemaError("%s: must be an object" % where)
    if raw.get("type") == "object":
        _only(raw, ("type", "properties") + DISPLAY_KEYS, where)
        if depth > CONFIG_MAX_DEPTH:
            raise SchemaError("%s: nesting deeper than %d" % (where, CONFIG_MAX_DEPTH))
        _describe(raw, where)
        props = _parse_props(raw.get("properties"), where, lambda n: bool(_PROP_RE.fullmatch(n)),
                             lambda n, w: _parse_node(raw["properties"][n], w, depth + 1))
        return {"type": "object", "props": props}
    if raw.get("type") == "array":
        _only(raw, ("type", "items", "minItems", "maxItems") + DISPLAY_KEYS, where)
        _describe(raw, where)
        lo, hi = raw.get("minItems", 0), raw.get("maxItems")
        isint = lambda v: isinstance(v, int) and not isinstance(v, bool)
        if not (isint(hi) and 1 <= hi <= CONFIG_MAX_LEAVES and isint(lo) and 0 <= lo <= hi):
            raise SchemaError("%s: array needs maxItems between 1 and %d and 0 <= minItems <= maxItems" % (where, CONFIG_MAX_LEAVES))
        return {"type": "array", "items": _parse_leaf(raw.get("items"), where + ".items"), "minItems": lo, "maxItems": hi}
    return _parse_leaf(raw, where)


def _parse_def(name, raw, where):
    if not isinstance(raw, dict):
        raise SchemaError("%s: must be an object" % where)
    flag = raw.get("flag")
    if not (isinstance(flag, str) and _FLAG_RE.fullmatch(flag)):
        raise SchemaError("%s: flag must match %s" % (where, _FLAG_RE.pattern))
    if flag in RESERVED_FLAGS:
        raise SchemaError("%s: flag %s is reserved for the tool layer" % (where, flag))
    as_ = raw.get("as")
    if "as" in raw and as_ not in ("kv", "json_file"):
        raise SchemaError("%s: as must be \"kv\" or \"json_file\"" % where)
    if raw.get("type") == "object":
        if not as_:
            raise SchemaError("%s: an object param needs as: \"kv\" or \"json_file\"" % where)
        _only(raw, ("type", "properties", "flag", "as") + DISPLAY_KEYS, where)
        if as_ == "kv":
            _describe(raw, where)

            def kv_leaf(k, w):
                leaf = _parse_leaf(raw["properties"][k], w)
                if leaf["type"] == "boolean":
                    raise SchemaError("%s: a kv value must be a number or a string" % w)
                return leaf
            props = _parse_props(raw.get("properties"), where, lambda k: bool(_KV_KEY_RE.fullmatch(k)), kv_leaf)
            return {"name": name, "flag": flag, "as": as_, "spec": {"type": "object", "props": props}}
        node = {k: raw[k] for k in ("type", "properties") + DISPLAY_KEYS if k in raw}
        return {"name": name, "flag": flag, "as": as_, "spec": _parse_node(node, where, 1)}
    if as_:
        raise SchemaError("%s: as is only for object params" % where)
    if raw.get("type") == "array":
        raise SchemaError("%s: a top-level param cannot be an array" % where)
    return {"name": name, "flag": flag, "spec": _parse_leaf(raw, where, ("flag",))}


def _parse_required_when(raw, params):
    """条件必填（docs/flow-params-schema.md §1.1）：param 取值为 equals 时 require 里的参数必给。与 flow-params.ts 的 parseRequiredWhen 同口径。"""
    if not isinstance(raw, list):
        raise SchemaError("required_when must be an array")
    out = []
    for i, rule in enumerate(raw):
        where = "required_when[%d]" % i
        if not isinstance(rule, dict):
            raise SchemaError("%s: must be an object" % where)
        _only(rule, ("param", "equals", "require"), where)
        param, equals, require = rule.get("param"), rule.get("equals"), rule.get("require")
        spec = next((p["spec"] for p in params if p["name"] == param), None) if isinstance(param, str) else None
        if not (spec and spec["type"] == "string" and "enum" in spec):
            raise SchemaError("%s: param must name a declared string param with an enum" % where)
        if not (isinstance(equals, str) and equals in spec["enum"]):
            raise SchemaError("%s: equals must be one of the enum values of %s" % (where, param))
        names = [p["name"] for p in params]
        if not (isinstance(require, list) and require and all(isinstance(n, str) and n in names for n in require)):
            raise SchemaError("%s: require must be a non-empty array of declared param names" % where)
        out.append({"param": param, "equals": equals, "require": list(require)})
    return out


def parse_params_schema(raw):
    """解析并校验环节的 params_schema（与 flow-params.ts 的 parseParamsSchema 同口径）；不合格抛 SchemaError。"""
    if not isinstance(raw, dict):
        raise SchemaError("must be an object")
    _only(raw, ("params", "required", "exclusive", "required_when"), "params_schema")
    if not isinstance(raw.get("params"), dict) or not raw["params"]:
        raise SchemaError("params must be a non-empty object")
    params = []
    for name, d in raw["params"].items():
        if not _NAME_RE.fullmatch(name) or name in EXCLUSIVE_TOP_LEVEL:
            raise SchemaError("bad param name \"%s\"" % name)
        params.append(_parse_def(name, d, "params.%s" % name))
    flags = [p["flag"] for p in params]
    for f in flags:
        if flags.count(f) > 1:
            raise SchemaError("duplicate flag %s" % f)
    if sum(1 for p in params if p.get("as") == "json_file") > 1:
        raise SchemaError("at most one json_file param per stage (the file path is fixed per stage)")
    names = [p["name"] for p in params]
    required = raw.get("required", [])
    if not (isinstance(required, list) and all(isinstance(r, str) and r in names for r in required)):
        raise SchemaError("required must list declared param names")
    exclusive = raw.get("exclusive", [])
    if not (isinstance(exclusive, list) and all(
            isinstance(g, list) and len(g) >= 2 and all(isinstance(n, str) and (n in names or n in EXCLUSIVE_TOP_LEVEL) for n in g)
            for g in exclusive)):
        raise SchemaError("exclusive must be groups of at least two names, each a declared param or one of %s"
                          % " / ".join(EXCLUSIVE_TOP_LEVEL))
    required_when = _parse_required_when(raw["required_when"], params) if "required_when" in raw else []
    return {"params": params, "required": list(required), "exclusive": [list(g) for g in exclusive],
            **({"required_when": required_when} if required_when else {})}


def quote(s):
    return "'" + s.replace("'", "'\\''") + "'"


def config_rel(run, stage):
    """json_file 参数的固定落盘路径（调用方不可给）；run 是运行目录名（out/runs/ 下）。"""
    return "out/runs/%s/%s_config.json" % (run, stage)


def _js_str(v):
    """与 JS String(number) 一致：整数值的浮点不带小数点（400.0 -> 400）。"""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _kind(v):
    return "array" if isinstance(v, list) else "null" if v is None else "boolean" if isinstance(v, bool) \
        else "number" if _is_num(v) else "string" if isinstance(v, str) else "object"


def _check_leaf(spec, v, path, w):
    w["leaves"] += 1

    def bad(why):
        w["errors"].append("%s %s" % (path, why))
    t = spec["type"]
    if t == "boolean":
        return v if isinstance(v, bool) else bad("must be a boolean, got %s" % _kind(v))
    if t in ("integer", "number"):
        if not _is_num(v) or (isinstance(v, float) and not math.isfinite(v)) or (t == "integer" and not _is_safe_int(v)):
            return bad("must be %s, got %s" % ("an integer" if t == "integer" else "a finite number", v if _is_num(v) else _kind(v)))
        if v < spec["minimum"] or v > spec["maximum"]:
            return bad("must be between %s and %s, got %s" % (spec["minimum"], spec["maximum"], v))
        return int(v) if t == "integer" else v
    if not isinstance(v, str):
        return bad("must be a string, got %s" % _kind(v))
    if "enum" in spec:
        return v if v in spec["enum"] else bad("must be one of %s" % ", ".join(spec["enum"]))
    if not (1 <= len(v) <= spec["maxLength"] and _PRINTABLE_RE.fullmatch(v) and not v.startswith("-") and re.fullmatch(spec["pattern"], v)):
        return bad("does not match pattern %s (1-%d printable characters, not starting with \"-\")" % (spec["pattern"], spec["maxLength"]))
    return v


_MISSING = object()


def _check_node(spec, v, path, w):
    if spec["type"] == "object":
        if not isinstance(v, dict):
            w["errors"].append("%s must be an object, got %s" % (path, _kind(v)))
            return _MISSING
        allowed = [n for n, _ in spec["props"]]
        for k in v:
            if k not in allowed:
                w["errors"].append("%s.%s is not a declared key (allowed: %s)" % (path, k, ", ".join(allowed)))
        out = {}
        for n, sub in spec["props"]:
            if n in v:
                r = _check_node(sub, v[n], "%s.%s" % (path, n), w)
                if r is not _MISSING and r is not None:
                    out[n] = r
        return out
    if spec["type"] == "array":
        if not isinstance(v, list):
            w["errors"].append("%s must be an array, got %s" % (path, _kind(v)))
            return _MISSING
        if not spec["minItems"] <= len(v) <= spec["maxItems"]:
            w["errors"].append("%s must have %d-%d items, got %d" % (path, spec["minItems"], spec["maxItems"], len(v)))
            return _MISSING
        items = [_check_leaf(spec["items"], x, "%s[%d]" % (path, i), w) for i, x in enumerate(v)]
        return items if all(x is not None for x in items) else _MISSING
    r = _check_leaf(spec, v, path, w)
    return _MISSING if r is None else r


def _canon(v):
    if isinstance(v, dict):
        return {k: _canon(v[k]) for k in sorted(v)}
    if isinstance(v, list):
        return [_canon(x) for x in v]
    return int(v) if isinstance(v, float) and v.is_integer() else v


def render_params(schema, params, run, stage, design=None, spec=None):
    """params 对照已解析的 schema 校验并渲染（与 flow-params.ts 的 renderParams 同口径）。
    返回 {"errors": [...]} 或 {"args": [命令行片段，含 flag，值已 quote，按 schema 声明顺序], "config": {"rel", "text"}（可选）}。
    空值（False 布尔、空对象）等价于没写；params 为 {} 时 args 为空，命令与不带 params 逐字节一致。"""
    if not isinstance(params, dict):
        return {"errors": ["params must be a JSON object, got %s" % _kind(params)]}
    w = {"errors": [], "leaves": 0}
    names = [p["name"] for p in schema["params"]]
    for k in params:
        if k not in names:
            w["errors"].append("unknown param \"%s\" (allowed: %s)" % (k, ", ".join(names)))
    args, config, present = [], None, set()
    for d in schema["params"]:
        if d["name"] not in params:
            continue
        before = w["leaves"]
        value = _check_node(d["spec"], params[d["name"]], d["name"], w)
        if value is _MISSING or value is False or value == {}:
            continue
        present.add(d["name"])
        if d.get("as") == "kv":
            for n, _ in d["spec"]["props"]:
                if n in value:
                    args.append("%s %s=%s" % (d["flag"], n, quote(_js_str(value[n]))))
        elif d.get("as") == "json_file":
            if w["leaves"] - before > CONFIG_MAX_LEAVES:
                w["errors"].append("%s has more than %d values" % (d["name"], CONFIG_MAX_LEAVES))
                continue
            text = json.dumps(_canon(value), indent=2, ensure_ascii=False) + "\n"
            if len(text) > CONFIG_MAX_BYTES:
                w["errors"].append("%s is larger than %d bytes" % (d["name"], CONFIG_MAX_BYTES))
                continue
            rel = config_rel(run, stage)
            config = {"rel": rel, "text": text}
            args.append("%s %s" % (d["flag"], quote(rel)))
        elif value is True:
            args.append(d["flag"])
        else:
            args.append("%s %s" % (d["flag"], quote(_js_str(value))))
    for r in schema["required"]:
        if r not in params:
            w["errors"].append("%s is required" % r)
    for rule in schema.get("required_when", []):
        if rule["param"] in params and params[rule["param"]] == rule["equals"]:
            for r in rule["require"]:
                if r not in params:
                    w["errors"].append("%s is required when %s is %s" % (r, rule["param"], rule["equals"]))
    for g in schema["exclusive"]:
        given = [n for n in g if n in present or (n == "design" and design) or (n == "spec" and spec)]
        if len(given) > 1:
            w["errors"].append("%s cannot be given together" % " and ".join(given))
    if w["errors"]:
        return {"errors": w["errors"]}
    return {"args": args, **({"config": config} if config else {})}


def format_param_errors(errors):
    return "; ".join(errors[:ERRORS_SHOWN]) + ("; (+%d more)" % (len(errors) - ERRORS_SHOWN) if len(errors) > ERRORS_SHOWN else "")


def _check_envs(envs):
    if not isinstance(envs, dict):
        return ["envs must be an object (the table of meanings of the execution classes)"]
    bad = []
    if sorted(map(canon_env, envs)) != sorted(ENVS):
        bad.append("the keys of envs must be exactly %s" % "|".join(ENVS))
    for name, e in envs.items():
        tag = "envs.%s" % name
        if not isinstance(e, dict):
            bad.append("%s is not an object" % tag)
            continue
        for k in ENV_KEYS:
            if k not in e:
                bad.append("%s is missing field %s" % (tag, k))
        for k in e:
            if k not in ENV_KEYS:
                bad.append("%s has unknown field %s" % (tag, k))
        for k in ("backend", "approval"):
            if k in e and not isinstance(e[k], bool):
                bad.append("%s %s must be a boolean" % (tag, k))
        for k in ("label", "description"):
            if k in e and not (isinstance(e[k], str) and e[k]):
                bad.append("%s %s must be a non-empty string" % (tag, k))
        if "image_role" in e and e["image_role"] not in IMAGE_ROLES:
            bad.append("%s image_role must be %s" % (tag, "|".join(IMAGE_ROLES)))
        if e.get("backend") is False and e.get("image_role") == "tool":
            bad.append("%s: a stage that does not go through the execution backend cannot be placed on a tool image" % tag)
        if e.get("backend") is False and e.get("approval") is True:
            bad.append("%s: a stage that does not go through the execution backend needs no approval (approval applies to jobs that occupy backend resources)" % tag)
    return bad


def _check_backends(s, tag, envs):
    """`backends` / `remote_only_reason` / `remote_only_issue` 的规则（§6.5）：只有 ["local","remote"]（缺省）与 ["remote"] 两种写法；
    仅远程必须带原因与跟踪 issue，其它写法不许带；不经执行后端的类别（envs.<类别>.backend=false）没有「远程」可言，不许标仅远程。"""
    bad = []
    bk = s.get("backends")
    if "backends" in s and not (isinstance(bk, list) and all(isinstance(x, str) for x in bk) and sorted(bk) in (["local", "remote"], ["remote"])):
        bad.append('%s backends must be ["local","remote"] (default) or ["remote"]' % tag)
        return bad
    only = isinstance(bk, list) and "local" not in bk
    if only:
        r, n = s.get("remote_only_reason"), s.get("remote_only_issue")
        if not (isinstance(r, str) and r.strip() and len(r) <= REASON_MAX_LENGTH and not _CONTROL_RE.search(r)):
            bad.append("%s remote-only stages must carry remote_only_reason (non-empty, at most %d characters, no control characters)" % (tag, REASON_MAX_LENGTH))
        if not (isinstance(n, int) and not isinstance(n, bool) and n > 0):
            bad.append("%s remote-only stages must carry remote_only_issue (tracking issue number, a positive integer)" % tag)
        env = env_entry(envs, s.get("env")) if isinstance(envs, dict) else None
        if isinstance(env, dict) and env.get("backend") is False:
            bad.append("%s env=%s does not go through the execution backend, so there is no remote and it cannot be marked remote-only" % (tag, s.get("env")))
    else:
        for k in ("remote_only_reason", "remote_only_issue"):
            if k in s:
                bad.append('%s is only written for stages whose backends is ["remote"]: %s' % (tag, k))
    return bad


def canon_env(env):
    """执行类别的归一名（别名换成表内名字）；其它值原样返回。"""
    return ENV_ALIASES.get(env, env) if isinstance(env, str) else env


def env_entry(envs, env):
    """在 `envs` 表里按执行类别取一项，两边都认别名；没有返回 None。"""
    for name, entry in envs.items():
        if canon_env(name) == canon_env(env):
            return entry
    return None


def validate(doc):
    """返回问题列表（空 = 合格）。"""
    bad = []
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA:
        return ["schema must be %d" % SCHEMA]
    stages = doc.get("stages")
    if not isinstance(stages, list) or not stages:
        return ["stages must be a non-empty array"]
    bad += _check_envs(doc.get("envs"))
    ids = [s.get("id") if isinstance(s, dict) else None for s in stages]
    for i, s in enumerate(stages):
        tag = "stages[%d](%s)" % (i, ids[i])
        if not isinstance(s, dict):
            bad.append("%s is not an object" % tag)
            continue
        for k in REQUIRED:
            if k not in s:
                bad.append("%s is missing field %s" % (tag, k))
        for k in s:
            if k not in REQUIRED + OPTIONAL:
                bad.append("%s has unknown field %s" % (tag, k))
        if not isinstance(s.get("id"), str) or not ID_RE.match(s["id"]):
            bad.append("%s id must match %s" % (tag, ID_RE.pattern))
        elif ids.count(s["id"]) > 1:
            bad.append("%s id is duplicated" % tag)
        if s.get("domain") not in DOMAINS:
            bad.append("%s domain must be %s" % (tag, "|".join(DOMAINS)))
        if canon_env(s.get("env")) not in ENVS:
            bad.append("%s env must be %s" % (tag, "|".join(ENVS)))
        if not isinstance(s.get("label"), str) or not s["label"]:
            bad.append("%s label must be a non-empty string" % tag)
        if not isinstance(s.get("needs_design"), bool):
            bad.append("%s needs_design must be a boolean" % tag)
        if "default" in s and not isinstance(s["default"], bool):
            bad.append("%s default must be a boolean" % tag)
        if "expected_s" in s and not (isinstance(s["expected_s"], (int, float)) and not isinstance(s["expected_s"], bool)
                                      and math.isfinite(s["expected_s"]) and s["expected_s"] > 0):
            bad.append("%s expected_s must be a positive number (seconds)" % tag)
        if "expected_peak_gb" in s and not (isinstance(s["expected_peak_gb"], (int, float)) and not isinstance(s["expected_peak_gb"], bool)
                                            and math.isfinite(s["expected_peak_gb"]) and s["expected_peak_gb"] > 0):
            bad.append("%s expected_peak_gb must be a positive number (GB)" % tag)
        if "pdk" in s and not (isinstance(s["pdk"], list) and s["pdk"] and all(isinstance(x, str) and x for x in s["pdk"])):
            bad.append("%s pdk must be a non-empty array of strings" % tag)
        bad += _check_backends(s, tag, doc.get("envs"))
        for k in ("requires", "after", "produces", "archs"):
            if k in s and not (isinstance(s[k], list) and all(isinstance(x, str) and x for x in s[k])):
                bad.append("%s %s must be an array of strings" % (tag, k))
        if isinstance(s.get("produces"), list) and not s["produces"]:
            bad.append("%s produces must not be empty" % tag)
        if ("archs" in s or "default" in s) and s.get("domain") != "digital":
            bad.append("%s archs / default are only for digital stages" % tag)
        if "params_schema" in s:
            try:
                parse_params_schema(s["params_schema"])
            except SchemaError as e:
                bad.append("%s params_schema: %s" % (tag, e))
        cmd = s.get("command")
        if not isinstance(cmd, str) or not cmd.strip():
            bad.append("%s command must be a non-empty string" % tag)
        else:
            names = []
            try:
                names = [f for _, f, _, _ in string.Formatter().parse(cmd) if f is not None]
            except ValueError as e:
                bad.append("%s command has a placeholder syntax error: %s" % (tag, e))
            if "run" not in names:
                bad.append("%s command is missing the {run} placeholder" % tag)
            extra = sorted(set(names) - PLACEHOLDERS)
            if extra:
                bad.append("%s command has an unregistered placeholder %s (only %s allowed)" % (tag, extra, sorted(PLACEHOLDERS)))
    known = {i for i in ids if isinstance(i, str)}
    graph = {}
    for s in stages:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str):
            continue
        deps = []
        for k in ("requires", "after"):
            for d in s.get(k, []) if isinstance(s.get(k, []), list) else []:
                if d not in known:
                    bad.append("%s: %s references a nonexistent stage %s" % (s["id"], k, d))
                elif d == s["id"]:
                    bad.append("%s: %s references itself" % (s["id"], k))
                else:
                    deps.append(d)
                    other = next(t for t in stages if t.get("id") == d)
                    if k == "requires" and other.get("domain") != s.get("domain"):
                        bad.append("%s: requires %s crosses domains; no hard dependencies across stacks (§11.6)" % (s["id"], d))
        graph[s["id"]] = deps
    # requires + after 合起来必须无环
    bad += _cycles(graph, "dependency cycle")
    _check_io(doc, stages, bad)
    return bad


def _cycles(graph, prefix):
    out, state = [], {}

    def visit(n, path):
        if state.get(n) == 2:
            return
        if state.get(n) == 1:
            out.append("%s: %s" % (prefix, " -> ".join(path[path.index(n):] + [n])))
            return
        state[n] = 1
        for d in graph.get(n, []):
            visit(d, path + [n])
        state[n] = 2

    for n in graph:
        visit(n, [])
    return out


def _producers(stages):
    """kind -> 产出它的环节 id（登记表顺序）。"""
    prod = {}
    for s in stages:
        for o in s.get("outputs", []):
            if isinstance(o, dict) and isinstance(o.get("kind"), str) and s["id"] not in prod.setdefault(o["kind"], []):
                prod[o["kind"]].append(s["id"])
    return prod


def _check_io(doc, stages, bad):
    """artifacts / inputs / outputs 的静态校验：引用、产出者、环、与手写 requires / after 的一致性。"""
    arts = doc.get("artifacts")
    if not isinstance(arts, dict) or not arts:
        bad.append("artifacts must be a non-empty object")
        return
    for kind, a in arts.items():
        w = "artifacts.%s" % kind
        if not ID_RE.match(kind):
            bad.append("%s kind must match %s" % (w, ID_RE.pattern))
        if not isinstance(a, dict):
            bad.append("%s is not an object" % w)
            continue
        for k in a:
            if k not in ARTIFACT_KEYS:
                bad.append("%s has unknown field %s" % (w, k))
        if not isinstance(a.get("label"), str) or not a["label"]:
            bad.append("%s label must be a non-empty string" % w)
        if a.get("origin") not in ORIGINS:
            bad.append("%s origin must be %s" % (w, "|".join(ORIGINS)))
    known = {k for k, a in arts.items() if isinstance(a, dict)}
    origin = {k: a.get("origin") for k, a in arts.items() if isinstance(a, dict)}
    used = set()
    for s in stages:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str):
            continue
        sid = s["id"]
        outs, ins = s.get("outputs"), s.get("inputs")
        if not isinstance(outs, list) or not outs:
            bad.append("%s outputs must be a non-empty array" % sid)
            outs = []
        if not isinstance(ins, list):
            bad.append("%s inputs must be an array (write [] when there are no inputs)" % sid)
            ins = []
        seen_out = set()
        for o in outs:
            if not isinstance(o, dict):
                bad.append("%s outputs has a non-object item" % sid)
                continue
            for k in o:
                if k not in OUTPUT_KEYS:
                    bad.append("%s outputs has unknown field %s" % (sid, k))
            k, f = o.get("kind"), o.get("file")
            if k not in known:
                bad.append("%s outputs references an unregistered kind %s" % (sid, k))
            else:
                used.add(k)
            if not (isinstance(f, str) and f and not f.startswith("/") and ".." not in f.split("/") and "\\" not in f
                    and not _CONTROL_RE.search(f)):
                bad.append("%s outputs[%s].file must be a relative path under the stage directory" % (sid, k))
            elif (k, f) in seen_out:
                bad.append("%s outputs has a duplicate %s:%s" % (sid, k, f))
            seen_out.add((k, f))
        params = s.get("params_schema", {}).get("params", {}) if isinstance(s.get("params_schema"), dict) else {}
        seen_in = set()
        for i in ins:
            if not isinstance(i, dict):
                bad.append("%s inputs has a non-object item" % sid)
                continue
            for k in i:
                if k == "from":
                    bad.append("%s inputs must not hand-write from: the producer is derived from outputs" % sid)
                elif k not in INPUT_KEYS:
                    bad.append("%s inputs has unknown field %s" % (sid, k))
            k = i.get("kind")
            w = "%s inputs[%s]" % (sid, k)
            if k not in known:
                bad.append("%s references an unregistered kind" % w)
            else:
                used.add(k)
            if k in seen_in:
                bad.append("%s is duplicated" % w)
            seen_in.add(k)
            if i.get("need") not in NEEDS:
                bad.append("%s need must be %s" % (w, "|".join(NEEDS)))
            dd = i.get("default_desc")
            if i.get("need") == "optional" and not (isinstance(dd, str) and dd.strip()):
                bad.append("%s is an optional input and must have default_desc (what happens by default)" % w)
            if "order_after" in i and not (i["order_after"] is True and i.get("need") == "optional"):
                bad.append("%s order_after can only be true on an optional input" % w)
            if i.get("need") == "required" and "default_desc" in i:
                bad.append("%s is a required input and must not have default_desc" % w)
            if "param" in i and not (isinstance(i["param"], str) and (i["param"] in params or i["param"] in EXCLUSIVE_TOP_LEVEL)):
                bad.append("%s param %s is not a parameter of this stage params_schema (nor %s)" % (w, i["param"], " / ".join(EXCLUSIVE_TOP_LEVEL)))
        if isinstance(s.get("needs_design"), bool) and s["needs_design"] != (DESIGN_KIND in seen_in):
            bad.append("%s needs_design=%s is inconsistent with whether input %s is declared" % (sid, str(s["needs_design"]).lower(), DESIGN_KIND))
    prod = _producers([s for s in stages if isinstance(s, dict) and isinstance(s.get("id"), str)])
    for k in sorted(known):
        if origin.get(k) == "stage" and k not in prod:
            bad.append("artifacts.%s has origin=stage but no stage produces it" % k)
        if k not in used:
            bad.append("artifacts.%s is not referenced by any stage" % k)
    graph = {}
    for s in stages:
        if not isinstance(s, dict) or not isinstance(s.get("id"), str) or not isinstance(s.get("inputs"), list):
            continue
        deps = []
        for i in s["inputs"]:
            if not isinstance(i, dict) or i.get("kind") not in known:
                continue
            k = i["kind"]
            if i.get("need") == "required" and origin.get(k) == "stage" and not prod.get(k):
                bad.append("%s: required input %s has no producing stage and its origin is not user" % (s["id"], k))
            if origin.get(k) == "stage":
                deps += [p for p in prod.get(k, []) if p not in deps]
        graph[s["id"]] = deps
    bad += _cycles(graph, "input dependency cycle")
    if bad:
        return
    want = derive_deps(doc)
    for s in stages:
        for k in ("requires", "after"):
            have = s.get(k, []) if isinstance(s.get(k, []), list) else []
            if sorted(have) != sorted(want[s["id"]][k]):
                bad.append("%s: %s %s is inconsistent with %s derived from inputs" % (s["id"], k, have, want[s["id"]][k]))


def derive_deps(doc):
    """由 inputs 推导每个环节的 requires / after（登记表里手写的必须与此一致）。
    只有必选输入、且 origin=stage 的 kind 产生边（可选输入缺了有缺省，用户直给的 kind 不要求产出环节）：
    唯一产出者在同 domain 且该输入没有 `param` 替代给法 → 硬依赖 requires；否则（可由参数直给、多个产出者、跨 domain）→ 软序 after。
    另外，标了 order_after 的可选输入也产生软序 after。"""
    arts, stages = doc["artifacts"], doc["stages"]
    prod = _producers(stages)
    domain = {s["id"]: s["domain"] for s in stages}
    out = {}
    for s in stages:
        req, aft = [], []
        for i in s["inputs"]:
            order = i.get("order_after") is True
            if not (i["need"] == "required" or order) or arts[i["kind"]]["origin"] != "stage":
                continue
            ps = [p for p in prod.get(i["kind"], []) if p != s["id"]]
            hard = not order and "param" not in i and len(ps) == 1 and domain[ps[0]] == s["domain"]
            for p in ps:
                if p not in (req if hard else aft):
                    (req if hard else aft).append(p)
        out[s["id"]] = {"requires": req, "after": [p for p in aft if p not in req]}
    return out


def satisfied(stage, available_kinds, params=None, doc=None):
    """环节的输入是否满足（纯函数；计划判分与 preflight 共用，不许各写一份）。
    stage：环节 id 或登记表里的环节对象；available_kinds：此刻已有的产物 kind；params：本次调用给的参数。
    一个输入算「给到」：其 kind 在 available_kinds 里，或它声明的 `param` 在 params 里有值（非 None / 空串）。
    返回 {ok, missing:[{kind, need:"required", produced_by, hint}], inputs_defaulted:[{kind, default_desc}]}：
    必选输入没给到 → missing（ok=False，调用方不得启动）；可选输入没给到 → inputs_defaulted（缺省兜底，必须如实回报，不许静默）。"""
    doc = doc if doc is not None else load_doc()
    st = stage if isinstance(stage, dict) else next((s for s in doc["stages"] if s["id"] == stage), None)
    if st is None:
        raise ValueError("unregistered stage %r" % (stage,))
    avail, params = set(available_kinds or ()), params or {}
    prod, arts = _producers(doc["stages"]), doc["artifacts"]
    missing, defaulted = [], []
    for i in st["inputs"]:
        pv = params.get(i["param"]) if "param" in i else None
        if i["kind"] in avail or (pv is not None and pv != ""):
            continue
        if i["need"] == "optional":
            defaulted.append({"kind": i["kind"], "default_desc": i["default_desc"]})
            continue
        ps = [p for p in prod.get(i["kind"], []) if p != st["id"]]
        how = ("run the stage first: " + " / ".join(ps)) if arts[i["kind"]]["origin"] == "stage" and ps else "provided by the user"
        if "param" in i:
            how += ", or give it directly with parameter %s" % i["param"]
        missing.append({"kind": i["kind"], "need": "required", "produced_by": ps,
                        "hint": "missing %s (%s): %s" % (i["kind"], arts[i["kind"]]["label"], how)})
    return {"ok": not missing, "missing": missing, "inputs_defaulted": defaulted}


def command_targets(stage):
    """环节命令里引用的脚本（相对仓库根的 .py / .sh）。发布包静态门禁与 tool_service 的可用性判断共用这一份解析。"""
    return [t for t in shlex.split(stage["command"]) if t.endswith((".py", ".sh"))]


def load_doc(path=PATH):
    """读注册表并校验；不合格直接抛 ValueError（调用方是启动路径，宁可当场停）。返回整份文档。"""
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    bad = validate(doc)
    if bad:
        raise ValueError("%s is invalid:\n  %s" % (path, "\n  ".join(bad)))
    return doc


def load(path=PATH):
    return load_doc(path)["stages"]


def env_class(env, path=PATH):
    """某执行类别的含义（`envs` 表的一项：backend / approval / image_role / label）；未知类别抛 KeyError。"""
    entry = env_entry(load_doc(path)["envs"], env)
    if entry is None:
        raise KeyError(env)
    return entry


def stage_env_class(stage_id, path=PATH):
    """某环节所属执行类别的含义。"""
    doc = load_doc(path)
    for s in doc["stages"]:
        if s["id"] == stage_id:
            return env_entry(doc["envs"], s["env"])
    raise KeyError(stage_id)


def stage_backends(stage):
    """某环节支持的执行后端（缺省两者都支持）。"""
    return tuple(stage.get("backends", BACKENDS))


def remote_only_stages(path=PATH):
    """所有明确仅远程的环节 [{id, reason, issue}]（注册表顺序）；发布门禁据此列清单（release_tools/remote_only.py）。"""
    return [{"id": s["id"], "reason": s["remote_only_reason"], "issue": s["remote_only_issue"]}
            for s in load(path) if "local" not in stage_backends(s)]


def remote_only_info(stage_id, path=PATH):
    """该环节仅远程则返回 {id, reason, issue}，否则 None；环节不存在抛 KeyError。"""
    ids = {s["id"] for s in load(path)}
    if stage_id not in ids:
        raise KeyError(stage_id)
    return next((r for r in remote_only_stages(path) if r["id"] == stage_id), None)


def stages(domain=None, path=PATH):
    return [s for s in load(path) if domain in (None, s["domain"])]


FLOW_PY_PREFIX = "python3 scripts/flow.py "


def stage_ids(domain, arch=None, default_only=False, path=PATH, flow_py_only=False):
    """某 domain 的环节 id（注册表里的顺序）；arch 只留该架构接通的，default_only 只留缺省要跑的，
    flow_py_only 只留由 flow.py 派发的（数字域里自带入口的环节，如 pnr，命令不是 flow.py）。"""
    return [s["id"] for s in stages(domain, path)
            if (arch is None or arch in s.get("archs", [arch]))
            and (not default_only or s.get("default", True))
            and (not flow_py_only or s["command"].startswith(FLOW_PY_PREFIX))]


def order(domain, path=PATH):
    """推荐顺序：按文件里的先后，再用 requires / after 做稳定的拓扑调整（被依赖的在前）。"""
    ss = stages(domain, path)
    done, out = set(), []
    pending = list(ss)
    while pending:
        for s in pending:
            deps = [d for d in s["requires"] + s.get("after", []) if d in {t["id"] for t in ss}]
            if all(d in done for d in deps):
                out.append(s["id"])
                done.add(s["id"])
                pending.remove(s)
                break
    return out


def render_markdown(path=PATH):
    """手动按顺序跑的命令清单：每个 domain 一张表，行序 = 推荐顺序。"""
    by = {s["id"]: s for s in load(path)}
    lines = []
    for d in DOMAINS:
        seq = order(d, path) if any(s["domain"] == d for s in by.values()) else []
        if not seq:
            continue
        lines += ["**%s**" % d, "", "| # | Stage | Description | Command (`{run}` = run directory) | Runs in | Hard deps | Soft order | Artifact kinds |",
                  "|---|---|---|---|---|---|---|---|"]
        for n, i in enumerate(seq, 1):
            s = by[i]
            lines.append("| %d | `%s` | %s | `%s` | %s | %s | %s | %s |" % (
                n, i, s["label"], s["command"], s["env"] + (", needs design point" if s["needs_design"] else "") + (", remote only" if "local" not in stage_backends(s) else ""),
                ", ".join(s["requires"]) or "—", ", ".join(s.get("after", [])) or "—", ", ".join(s["produces"])))
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def capabilities(path=PATH):
    """环节的输入 / 输出 / 产物清单（agent 与 UI 读的 capabilities 视图的 Python 口径）：
    artifacts 带产出者与使用者；每个环节带输入（含产出者）、按 kind 归并的输出文件、推导出的 requires / after。"""
    doc = load_doc(path)
    prod = _producers(doc["stages"])
    cons = {}
    for s in doc["stages"]:
        for i in s["inputs"]:
            cons.setdefault(i["kind"], []).append(s["id"])
    stages_out = []
    for s in doc["stages"]:
        outs = {}
        for o in s["outputs"]:
            outs.setdefault(o["kind"], []).append(o["file"])
        stages_out.append({
            "id": s["id"], "domain": s["domain"], "label": s["label"],
            "inputs": [{**i, "produced_by": [p for p in prod.get(i["kind"], []) if p != s["id"]]} for i in s["inputs"]],
            "outputs": [{"kind": k, "files": f} for k, f in outs.items()],
            "requires": s["requires"], "after": s.get("after", [])})
    return {"artifacts": {k: {**a, "produced_by": prod.get(k, []), "consumed_by": cons.get(k, [])} for k, a in doc["artifacts"].items()},
            "stages": stages_out}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--markdown", action="store_true", help="render the manual command list")
    ap.add_argument("--capabilities", action="store_true", help="render the input / output / artifact list (JSON)")
    ap.add_argument("--remote-only", action="store_true", help="list the stages that are explicitly remote-only (JSON array)")
    ap.add_argument("--path", default=PATH)
    a = ap.parse_args()
    try:
        ss = load(a.path)
        caps = capabilities(a.path) if a.capabilities else None
    except ValueError as e:
        sys.exit(str(e))
    if a.remote_only:
        print(json.dumps(remote_only_stages(a.path), ensure_ascii=False, indent=2))
    elif caps is not None:
        print(json.dumps(caps, ensure_ascii=False, indent=2))
    elif a.markdown:
        sys.stdout.write(render_markdown(a.path))
    else:
        for s in ss:
            print("%-8s %-9s %-9s requires=%s  %s" % (s["id"], s["domain"], s["env"], s["requires"], s["label"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
