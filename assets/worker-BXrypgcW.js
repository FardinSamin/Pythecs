const e=Uint32Array.from({length:256},(e,t)=>{for(let e=0;e<8;e++)t=t&1?0xedb88320^t>>>1:t>>>1;return t}),t=t=>{let n=-1;for(let r=0;r<t.length;r++)n=e[(n^t[r])&255]^n>>>8;return~n>>>0};function n(e){let n=new TextEncoder,r=[],i=[],a=0,o=0;for(let s of e){let e=n.encode(s.path),c=n.encode(s.text),l=t(c),u=/* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(30)),d=/* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(46));for(let[t,n]of[[u,4],[d,6]])t.setUint16(n,20,!0),t.setUint16(n+2,2048,!0),t.setUint16(n+8,33,!0),t.setUint32(n+10,l,!0),t.setUint32(n+14,c.length,!0),t.setUint32(n+18,c.length,!0),t.setUint16(n+22,e.length,!0);u.setUint32(0,67324752,!0),d.setUint32(0,33639248,!0),d.setUint16(4,20,!0),d.setUint32(42,a,!0),r.push(u.buffer,e,c),i.push(d.buffer,e),a+=30+e.length+c.length,o+=46+e.length}let s=/* @__PURE__ */ new DataView(/* @__PURE__ */ new ArrayBuffer(22));return s.setUint32(0,0x6054b50,!0),s.setUint16(8,e.length,!0),s.setUint16(10,e.length,!0),s.setUint32(12,o,!0),s.setUint32(16,a,!0),new Blob([...r,...i,s.buffer],{type:`application/zip`})}let r=null;const i=e=>self.postMessage(e);self.onmessage=async({data:e})=>{if(e.type===`load`)try{let[{loadPyodide:t},a]=await Promise.all([import(
/* @vite-ignore */
e.base+`pyodide.mjs`),fetch(e.base+`stdlib.json`).then(e=>{if(!e.ok)throw Error(`Python's library did not load (${e.status})`);return e.json()})]),o=URL.createObjectURL(n(a)),s=await t({indexURL:e.base,stdLibURL:o});URL.revokeObjectURL(o),s.FS.writeFile(`/home/pyodide/runner.py`,`"""Runs one piece of learner code against one case and reports what happened.

The same file runs in the browser and in the course builder, so expected results
and learner results always come from the same place. Everything crosses the
boundary as JSON text.
"""
import ast
import io
import json
import opcode
import os
import shutil
import sys
import tempfile
import traceback
import types

FILE = "<your code>"
MAX_OUT = 16_000
MAX_LINES = 250_000
MAX_TRACE = 400
# The browser gives Python a small stack, and running out of it ends Python altogether.
# Calls that go through Python's own internals (properties, __str__, sorted) use far more of it.
MAX_DEPTH = 900
MAX_HARD_DEPTH = 40


class RunawayLoop(BaseException):
    pass


class TooMuchOutput(BaseException):
    pass


class Out(io.TextIOBase):
    def __init__(self):
        self.parts, self.size = [], 0

    def writable(self):
        return True

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError("write() argument must be str, not " + type(text).__name__)
        if self.size + len(text) > MAX_OUT:
            self.parts.append(text[: MAX_OUT - self.size])
            self.size = MAX_OUT
            raise TooMuchOutput()
        self.parts.append(text)
        self.size += len(text)
        return len(text)

    def text(self):
        return "".join(self.parts)


def short(value, limit=120):
    try:
        text = repr(value)
    except BaseException as exc:
        text = f"<{type(value).__name__}: its repr failed with {type(exc).__name__}>"
    return text if len(text) <= limit else text[: limit - 1] + "…"


def typed(value):
    """Type and value together, so 1, 1.0, True and '1' never look the same."""
    if isinstance(value, dict):
        # Key order is not part of being equal for a dict.
        return ["dict", sorted(([typed(k), typed(v)] for k, v in value.items()), key=repr)]
    if isinstance(value, (set, frozenset)):
        return [type(value).__name__, sorted((typed(v) for v in value), key=repr)]
    if isinstance(value, (list, tuple)):
        return [type(value).__name__, [typed(v) for v in value]]
    if isinstance(value, float):
        return ["float", repr(round(value, 9))]
    if isinstance(value, types.GeneratorType):
        return ["generator", ""]
    if type(value).__module__ not in ("builtins",):
        return ["object " + type(value).__name__, short(value) if type(value).__repr__ is not object.__repr__ else ""]
    return [type(value).__name__, repr(value)]


def is_user_name(name, value):
    return not (name.startswith("_") or isinstance(value, types.ModuleType))


def snapshot(scope):
    rows = []
    for name, value in list(scope.items()):
        if not is_user_name(name, value) or name == ".0":
            continue
        if isinstance(value, types.FunctionType):
            rows.append([name, "function", "function", 0])
        elif isinstance(value, type):
            rows.append([name, "class", "class", 0])
        else:
            shared = isinstance(value, (list, dict, set)) or (
                type(value).__module__ == "__main__")
            rows.append([name, short(value, 90), type(value).__name__, id(value) if shared else 0])
    return rows


class Watch:
    """Counts executed lines to stop endless loops, and records steps on request."""

    def __init__(self, record, out, hidden):
        self.record, self.out, self.hidden = record, out, hidden
        self.count, self.steps, self.full = 0, [], False
        self.last = None
        self.calls, self.hard = [], 0

    def enter(self, frame):
        name, back = frame.f_code.co_name, frame.f_back
        hard = name != "<module>" and (name.startswith(("__", "<")) or not (
            back and back.f_code.co_filename == FILE
            and opcode.opname[back.f_code.co_code[back.f_lasti]].startswith("CALL")))
        self.calls.append(hard)
        self.hard += hard
        if self.hard > MAX_HARD_DEPTH or len(self.calls) > MAX_DEPTH:
            self.leave()
            raise RecursionError("maximum recursion depth exceeded")

    def leave(self):
        if self.calls:
            self.hard -= self.calls.pop()

    def add(self, frame, event, extra=None):
        if len(self.steps) >= MAX_TRACE:
            self.full = True
            return
        frames, f = [], frame
        while f is not None:
            if f.f_code.co_filename == FILE and not f.f_code.co_name.startswith("<gen"):
                name = f.f_code.co_name
                rows = snapshot(f.f_locals)
                if name == "<module>":
                    rows = [r for r in rows if r[0] not in self.hidden]
                    name = ""
                frames.append([name, rows])
            f = f.f_back
        self.steps.append({"line": frame.f_lineno, "event": event, "frames": frames[::-1],
                           "out": self.out.size, "extra": extra})

    def __call__(self, frame, event, arg):
        if frame.f_code.co_filename != FILE:
            return None
        if event == "call":
            self.enter(frame)
        elif event == "return":
            self.leave()
        if event == "line":
            self.count += 1
            self.last = frame
            if self.count > MAX_LINES:
                raise RunawayLoop()
            if self.record:
                self.add(frame, "line")
        elif event == "return" and self.record:
            if frame.f_code.co_name == "<module>":
                self.add(frame, "end")
            elif not frame.f_code.co_name.startswith("<"):
                self.add(frame, "return", short(arg, 90))
        return self


def describe(exc, source):
    lines = source.split("\\n")
    line = None
    if isinstance(exc, SyntaxError) and exc.filename == FILE:
        line = exc.lineno
    else:
        for frame, lineno in traceback.walk_tb(exc.__traceback__):
            if frame.f_code.co_filename == FILE:
                line = lineno
    said = "".join(traceback.TracebackException.from_exception(exc, limit=0).format_exception_only()).strip()
    said = said.split("\\n")[-1]
    info = {"type": type(exc).__name__, "said": said[:600], "line": line,
            "text": lines[line - 1].strip()[:200] if line and 0 < line <= len(lines) else ""}
    if isinstance(exc, SyntaxError):
        info["column"] = exc.offset
    if isinstance(exc, (KeyError, NameError)):
        info["name"] = str(getattr(exc, "name", None) or (exc.args[0] if exc.args else ""))
    return info


def stuck(kind, watch, source):
    frame = watch.last if watch else None
    line = frame.f_lineno if frame else None
    return {"type": kind, "said": "", "line": line,
            "text": source.split("\\n")[line - 1].strip()[:200] if line else "",
            "vars": snapshot(frame.f_locals)[:6] if frame else []}


def needs(source, rules):
    """Checks the few constructs an exercise says it requires. Returns the first missing one."""
    tree = ast.parse(source)
    nodes = list(ast.walk(tree))
    kinds = {"for": (ast.For, ast.comprehension), "forloop": ast.For, "while": ast.While, "if": ast.If,
             "def": ast.FunctionDef, "class": ast.ClassDef, "with": ast.With, "try": ast.Try,
             "fstring": ast.JoinedStr, "listcomp": ast.ListComp, "dictcomp": ast.DictComp,
             "yield": (ast.Yield, ast.YieldFrom), "slice": ast.Slice, "assert": ast.Assert,
             "raise": ast.Raise, "import": (ast.Import, ast.ImportFrom), "break": ast.Break,
             "genexp": ast.GeneratorExp, "return": ast.Return, "boolop": ast.BoolOp}
    calls = set()
    for n in nodes:
        if isinstance(n, ast.Call):
            calls.add(n.func.id if isinstance(n.func, ast.Name) else getattr(n.func, "attr", ""))
        elif isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load):
            calls.add(n.id)  # A function handed to map or sorted counts as used.
    for rule in rules:
        name, _, least = rule.partition("*")
        banned = name.startswith("no-")
        name = name.removeprefix("no-")
        if name == "elif":
            found = sum(isinstance(n, ast.If) and len(n.orelse) == 1 and isinstance(n.orelse[0], ast.If) for n in nodes)
        elif name == "else":
            found = sum(isinstance(n, ast.If) and bool(n.orelse) for n in nodes)
        elif name == "chain":
            found = sum(isinstance(n, ast.Compare) and len(n.ops) > 1 for n in nodes)
        elif name == "in":
            found = sum(isinstance(n, ast.Compare) and any(isinstance(o, (ast.In, ast.NotIn)) for o in n.ops) for n in nodes)
        elif name == "recursion":
            found = sum(isinstance(n, ast.FunctionDef) and any(
                isinstance(c, ast.Call) and isinstance(c.func, ast.Name) and c.func.id == n.name
                for c in ast.walk(n)) for n in nodes)
        elif name in kinds:
            found = sum(isinstance(n, kinds[name]) for n in nodes)
        else:
            found = int(name.removesuffix("()") in calls)
        if banned == (found >= int(least or 1)):
            return rule
    return None


def run(source, case):
    out, result = Out(), {"value": None, "error": None, "files": {}, "need": None, "trace": None}
    space = types.ModuleType("__main__")
    scope = space.__dict__
    here, old = os.getcwd(), (sys.stdin, sys.stdout, sys.stderr, sys.argv, sys.modules.get("__main__"), list(sys.path))
    folder = tempfile.mkdtemp()
    modules = set(sys.modules)
    watch = None
    try:
        for name, text in (case.get("files") or {}).items():
            path = os.path.join(folder, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(text)
        os.chdir(folder)
        sys.path.insert(0, folder)
        sys.dont_write_bytecode = True
        sys.modules["__main__"] = space
        sys.argv = ["program.py", *(case.get("argv") or [])]
        sys.stdin = io.StringIO(case.get("stdin") or "")
        sys.stdout = sys.stderr = out
        if case.get("inputs"):
            exec(case["inputs"], scope)
        if case.get("pre"):
            exec(compile(case["pre"], "<given>", "exec"), scope)
        if case.get("name"):
            scope["__name__"] = case["name"]
        hidden = {k for k, v in scope.items() if isinstance(v, (types.FunctionType, type))}
        watch = Watch(case.get("trace"), out, hidden)
        try:
            code = compile(source, FILE, "exec")
            if case.get("need"):
                result["need"] = needs(source, case["need"])
            sys.settrace(watch)
            exec(code, scope)
            call = case.get("call")
            if call:
                tree = ast.parse(call)
                last = tree.body.pop() if isinstance(tree.body[-1], ast.Expr) else None
                exec(compile(tree, "<check>", "exec"), scope)
                if last:
                    value = eval(compile(ast.Expression(last.value), "<check>", "eval"), scope)
                    result["value"] = {"repr": short(value, 400), "typed": json.dumps(typed(value)),
                                       "type": type(value).__name__}
        finally:
            sys.settrace(None)
    except RunawayLoop:
        result["error"] = stuck("EndlessLoop", watch, source)
    except TooMuchOutput:
        result["error"] = stuck("TooMuchOutput", watch, source)
    except SystemExit as exc:
        result["exit"] = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
        if isinstance(exc.code, str):
            try:
                out.write(exc.code + "\\n")
            except TooMuchOutput:
                pass
    except BaseException as exc:
        result["error"] = describe(exc, source)
    finally:
        sys.settrace(None)
        sys.stdin, sys.stdout, sys.stderr, sys.argv = old[:4]
        if old[4] is not None:
            sys.modules["__main__"] = old[4]
        sys.path[:] = old[5]
        for name in set(sys.modules) - modules:
            if getattr(sys.modules[name], "__file__", None) and str(sys.modules[name].__file__).startswith(folder):
                del sys.modules[name]
        before = case.get("files") or {}
        for base, _, names in os.walk(folder):
            for name in names:
                path = os.path.join(base, name)
                rel = os.path.relpath(path, folder).replace(os.sep, "/")
                if "__pycache__" in rel:
                    continue
                try:
                    with open(path, encoding="utf-8", newline="") as f:
                        text = f.read(MAX_OUT)
                except (UnicodeDecodeError, OSError):
                    text = "<not text>"
                if before.get(rel) != text:
                    result["files"][rel] = text
        os.chdir(here)
        shutil.rmtree(folder, ignore_errors=True)
    result["out"] = out.text()
    if watch and case.get("trace"):
        result["trace"] = {"steps": watch.steps, "full": watch.full}
    return result


def run_json(source, case):
    return json.dumps(run(source, json.loads(case)))
`),r=s.pyimport(`runner`).run_json,r(`pass`,`{}`),i({type:`ready`,version:s.runPython(`import sys; sys.version.split()[0]`)})}catch(e){i({type:`failed`,message:e instanceof Error?e.message:JSON.stringify(e)})}else try{i({type:`done`,id:e.id,result:JSON.parse(r(e.source,JSON.stringify(e.given)))})}catch(t){i({type:`crashed`,id:e.id,message:String(t)})}};