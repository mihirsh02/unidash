"""Confine a PromQL query to the servers a caller may see - on the way IN.

Scoping used to happen only on the way back: run the caller's query as
written, then drop every result series whose `server_id` label was not one of
theirs. That trusts a label the query itself can write. A viewer limited to
one domain could send

    label_replace(node_uname_info, "server_id", "<one of my ids>", "", "")

and every machine's hostname came back wearing their own id. Joins
(`group_left(server_id)`) do the same thing more quietly. A filter on results
cannot tell a real label from a forged one.

So the query is rewritten before Prometheus sees it: every metric selector in
it gets `server_id=~"<the caller's ids>"` added. Whatever the query then does
with labels, every series it can touch already belongs to the caller, so there
is nothing left to forge its way to. The result filter stays as a second layer.

The rewrite is done on the text, by a small tokenizer, and then CHECKED by
Prometheus itself: /api/v1/parse_query returns the syntax tree of the
rewritten query, and every vector and matrix selector in it must carry exactly
the matcher added here. A query the tokenizer misreads therefore fails the
check and is refused - a bug here costs the caller an error, never a leak.

Admins are not rewritten (they see everything). Rewrites are cached, since
the dashboard sends the same few dozen queries on every refresh tick.
"""

from __future__ import annotations

import json
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from typing import Any, Callable, Iterable, Optional

LABEL = "server_id"

#: Matches no server. `=~""` would NOT do: an empty regex also matches every
#: series that has no server_id label at all.
NOTHING = "__no_server__"

_IDENT = re.compile(r"[A-Za-z_:][A-Za-z0-9_:]*")
_ID_OK = re.compile(r"^[A-Za-z0-9_.-]+$")

#: Words that are never a metric name in the position they appear.
_KEYWORDS = {
    "and", "or", "unless", "by", "without", "on", "ignoring", "group_left",
    "group_right", "bool", "offset", "atan2", "inf", "nan", "anchored", "smoothed",
}
#: Keywords followed by a parenthesised list of LABEL names, not expressions.
_LABEL_LISTS = {"by", "without", "on", "ignoring", "group_left", "group_right"}
#: Aggregation operators: `sum by (x) (...)` has `by` between the name and "(".
_AGGREGATIONS = {
    "sum", "min", "max", "avg", "group", "stddev", "stdvar", "count",
    "count_values", "bottomk", "topk", "quantile", "limitk", "limit_ratio",
}

class ScopeError(ValueError):
    """The query could not be confined; the message is safe to show."""


class UpstreamError(ScopeError):
    """Prometheus could not give an answer right now - not a verdict on the query.

    Unreachable, a 5xx (a Prometheus replaying its WAL answers 503 for
    minutes), a proxy's HTML error page. Never cached: the same query will
    very likely be fine in a moment, and remembering the failure turned a
    Prometheus restart into "HTTP 503" on those queries until the API itself
    was restarted - for viewers and domain moderators only, since admins are not
    rewritten, which made it look like a permissions bug.
    """


#: The only statuses whose refusal is a property of the QUERY: a parse error
#: (400) or an expression Prometheus cannot execute (422). Those answers will
#: be the same next time, and are what the cache is for.
_VERDICT_STATUSES = (400, 422)


def matcher_value(ids: Iterable[str]) -> str:
    """The regex for the caller's ids. Ids are generated hex; anything else is refused."""
    ids = sorted(set(ids))
    for i in ids:
        if not _ID_OK.match(i):
            raise ScopeError("a server id contains unexpected characters")
    return "|".join(ids) if ids else NOTHING


def inject(expr: str, value: str) -> str:
    """Add `server_id=~"value"` to every selector in `expr`. Text only; see check()."""
    matcher = f'{LABEL}=~"{value}"'
    out: list[str] = []
    i, n = 0, len(expr)

    def skip_ws(j: int) -> int:
        while j < n and expr[j].isspace():
            j += 1
        return j

    def copy_string(j: int) -> int:
        quote = expr[j]
        k = j + 1
        while k < n:
            if expr[k] == "\\" and quote != "`":
                k += 2
                continue
            if expr[k] == quote:
                return k + 1
            k += 1
        raise ScopeError("unterminated string in query")

    def copy_braces(j: int) -> int:
        """expr[j] == '{'. Emit the braces with the matcher added; return index after '}'."""
        k = j + 1
        while k < n and expr[k] != "}":
            k = copy_string(k) if expr[k] in "\"'`" else k + 1
        if k >= n:
            raise ScopeError("unclosed { in query")
        inner = expr[j + 1:k]
        out.append("{" + matcher + ("," + inner if inner.strip() else "") + "}")
        return k + 1

    def copy_parens(j: int) -> int:
        """expr[j] == '('. Copy a label list verbatim; return index after ')'."""
        k = expr.find(")", j)
        if k < 0:
            raise ScopeError("unclosed ( in query")
        out.append(expr[j:k + 1])
        return k + 1

    while i < n:
        c = expr[i]
        if c.isspace():
            out.append(c)
            i += 1
        elif c == "#":  # a comment runs to the end of the line
            k = expr.find("\n", i)
            k = n if k < 0 else k
            out.append(expr[i:k])
            i = k
        elif c in "\"'`":
            k = copy_string(i)
            out.append(expr[i:k])
            i = k
        elif c == "[":  # a range or subquery window: durations only
            k = expr.find("]", i)
            if k < 0:
                raise ScopeError("unclosed [ in query")
            out.append(expr[i:k + 1])
            i = k + 1
        elif c == "{":  # a selector with no metric name: {job="x"}
            i = copy_braces(i)
        elif c.isdigit() or (c == "." and i + 1 < n and expr[i + 1].isdigit()):
            k = i + 1
            while k < n and (expr[k].isalnum() or expr[k] in "._"):
                k += 1
            # 1e+3: the sign belongs to the number.
            if k < n and expr[k] in "+-" and expr[k - 1] in "eE" and not expr[i:k].lower().startswith("0x"):
                k += 1
                while k < n and expr[k].isdigit():
                    k += 1
            out.append(expr[i:k])
            i = k
        elif ident := _IDENT.match(expr, i):
            word = ident.group(0)
            k = i + len(word)
            out.append(word)
            nxt = skip_ws(k)
            lower = word.lower()
            if lower in _LABEL_LISTS:
                out.append(expr[k:nxt])
                i = copy_parens(nxt) if nxt < n and expr[nxt] == "(" else nxt
            elif lower in _KEYWORDS:
                i = k
            elif nxt < n and expr[nxt] == "(":
                i = k  # a function call
            elif word in _AGGREGATIONS and (after := _IDENT.match(expr, nxt)) and \
                    after.group(0).lower() in ("by", "without"):
                i = k  # `sum by (...) (...)`
            elif nxt < n and expr[nxt] == "{":
                out.append(expr[k:nxt])
                i = copy_braces(nxt)
            else:
                out.append("{" + matcher + "}")  # a bare metric name
                i = k
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _walk(node: Any) -> Iterable[dict]:
    if isinstance(node, dict):
        yield node
        for v in node.values():
            yield from _walk(v)
    elif isinstance(node, list):
        for v in node:
            yield from _walk(v)


def check(tree: Any, value: str) -> None:
    """Every selector in the parsed tree must carry our matcher, exactly."""
    selectors = [n for n in _walk(tree) if n.get("type") in ("vectorSelector", "matrixSelector")]
    for sel in selectors:
        ok = any(
            m.get("name") == LABEL and m.get("type") == "=~" and m.get("value") == value
            for m in sel.get("matchers") or []
        )
        if not ok:
            raise ScopeError("that query could not be limited to your servers")


def relabel_sources(tree: Any) -> set[str]:
    """Every label a label_replace/label_join in the tree reads FROM.

    For a signed-out caller, whose protection is that machine-naming labels
    are stripped from results by NAME, copying `instance` into a label called
    anything else would walk straight past that. The dashboard's own
    relabelling copies from "" and `device` only, so refusing sensitive
    SOURCES costs it nothing.
    """
    found: set[str] = set()
    for node in _walk(tree):
        func = node.get("func") if node.get("type") == "call" else None
        name = func.get("name") if isinstance(func, dict) else None
        args = node.get("args") or []
        if name == "label_replace" and len(args) >= 4:
            found.add(str(args[3].get("val", "")))
        elif name == "label_join":
            found.update(str(a.get("val", "")) for a in args[3:] if isinstance(a, dict))
    return found


ParseFn = Callable[[str], Any]


def prometheus_parser(prom_url: str, timeout: float = 5.0) -> ParseFn:
    """parse(expr) -> syntax tree, via Prometheus' own parser. Raises ScopeError."""

    def parse(expr: str) -> Any:
        url = f"{prom_url}/api/v1/parse_query?{urllib.parse.urlencode({'query': expr})}"
        try:
            with urllib.request.urlopen(url, timeout=timeout) as resp:  # noqa: S310 - our own Prometheus
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code not in _VERDICT_STATUSES:
                raise UpstreamError(f"Prometheus answered HTTP {exc.code}; try again shortly") from exc
            try:
                body = json.loads(exc.read().decode("utf-8"))
            except Exception as bad:
                # A 400 that is not Prometheus' JSON is not Prometheus' parser
                # talking - a proxy in the way, most likely - so it is no
                # verdict on the query either.
                raise UpstreamError(f"Prometheus answered HTTP {exc.code} without an explanation") from bad
            if not isinstance(body, dict):
                raise UpstreamError(f"Prometheus answered HTTP {exc.code} without an explanation") from exc
            raise ScopeError(body.get("error") or "Prometheus refused the query") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise UpstreamError(f"cannot reach Prometheus: {exc}") from exc
        try:
            body = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as exc:
            raise UpstreamError(
                "Prometheus answered with something that is not JSON - is a proxy in the way?"
            ) from exc
        if not isinstance(body, dict) or body.get("status") != "success":
            # A 200 that says "error" is not something Prometheus does for a
            # bad query (that is a 400), so it is not trusted as a verdict.
            error = body.get("error") if isinstance(body, dict) else None
            raise UpstreamError(error or "Prometheus did not answer the parse request")
        return body.get("data")

    return parse


class Scoper:
    """Rewrites and checks queries, remembering the answers."""

    def __init__(self, parse: ParseFn, size: int = 4096):
        self._parse = parse
        self._size = size
        self._cache: OrderedDict[tuple, str | ScopeError] = OrderedDict()
        self._lock = threading.Lock()

    def confine(self, expr: str, ids: Iterable[str]) -> str:
        """The query limited to `ids`. Raises ScopeError."""
        value = matcher_value(ids)
        key = ("scope", expr, value)
        return self._cached(key, lambda: self._confine(expr, value))

    def _confine(self, expr: str, value: str) -> str:
        rewritten = inject(expr, value)
        check(self._parse(rewritten), value)
        return rewritten

    def refuse_relabelling(self, expr: str, sensitive: Iterable[str]) -> str:
        """For signed-out callers: the query unchanged, unless it copies a
        machine-naming label into another one."""
        sensitive = frozenset(sensitive)
        key = ("anon", expr)

        def run() -> str:
            copied = relabel_sources(self._parse(expr)) & sensitive
            if copied:
                raise ScopeError(f"copying {', '.join(sorted(copied))} is available after signing in")
            return expr

        return self._cached(key, run)

    def _cached(self, key: tuple, compute: Callable[[], str]) -> str:
        with self._lock:
            hit = self._cache.get(key)
            if hit is not None:
                self._cache.move_to_end(key)
        if hit is None:
            try:
                hit = compute()
            except UpstreamError:
                # Transient - unreachable, a 5xx, a proxy's page. Not a
                # verdict on the query, so never remembered as one.
                raise
            except ScopeError as err:
                hit = err
            with self._lock:
                self._cache[key] = hit
                while len(self._cache) > self._size:
                    self._cache.popitem(last=False)
        if isinstance(hit, ScopeError):
            raise hit
        return hit


_default: Optional[Scoper] = None


def default(prom_url: str) -> Scoper:
    global _default
    if _default is None:
        _default = Scoper(prometheus_parser(prom_url))
    return _default
