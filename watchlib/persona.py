"""串联 AstrBot 的人格（Persona）。

AstrBot 4.x 把人格存在 ``context.persona_manager`` 里，一次消息用哪个人格由会话配置
决定。插件在这里做两件事：

* 解析「当前会话用的人格」：优先按会话配置（``resolve_selected_persona``），
  拿不到就退回默认人格（``get_default_persona_v3``）；
* 把人格的提示词、名字、预设对话交给观影引擎，让观影室里的 AI 和聊天里是同一个人。

不同 AstrBot 版本的人格接口略有差异，这里全部用 ``getattr`` + 兜底调用，
找不到就退回插件配置里的 ``persona_prompt``，不影响看片。
"""

from __future__ import annotations

import asyncio
import inspect
import time
from typing import Any, Callable

__all__ = ["PersonaBridge"]

# 人格改了之后多久才重新读一次（秒）：人格是低频变更，但用户会现场改
_CACHE_TTL = 45.0

_MAX_PROMPT = 4000
_MAX_BEGIN = 12


class PersonaBridge:
    """读取 AstrBot 人格，给观影引擎用。"""

    def __init__(
        self,
        context,
        config_getter: Callable[[], Any] | None = None,
        logger=None,
    ) -> None:
        self.context = context
        self._config_getter = config_getter
        self.logger = logger
        self._cache: dict[str, tuple[float, dict]] = {}
        self._last: dict = {}
        self._error = ""
        self._hits = 0

    # ------------------------------------------------------------------ 配置
    def _conf(self, key: str, default: Any = None) -> Any:
        getter = self._config_getter
        if getter is None:
            return default
        try:
            value = (getter() or {}).get(key, default)
        except Exception:  # noqa: BLE001
            return default
        return default if value is None else value

    @property
    def mode(self) -> str:
        mode = str(self._conf("persona_mode", "auto") or "auto").strip().lower()
        return mode if mode in ("auto", "manual", "off") else "auto"

    @property
    def enabled(self) -> bool:
        return self.mode != "off"

    # ------------------------------------------------------------------ 解析
    async def resolve(self, umo: str | None) -> dict:
        """返回 ``{name, prompt, begin_dialogs, source}``；拿不到就给空字典。"""

        if not self.enabled:
            return {}
        manual = str(self._conf("persona_prompt", "") or "").strip()
        if self.mode == "manual":
            return {
                "name": str(self._conf("bot_name", "") or "").strip(),
                "prompt": manual,
                "begin_dialogs": [],
                "source": "manual" if manual else "",
            }

        key = (umo or "").strip()
        now = time.time()
        cached = self._cache.get(key)
        if cached and now - cached[0] < _CACHE_TTL:
            return cached[1]

        info = await self._resolve_from_astrbot(key)
        extra = manual
        if extra and extra not in (info.get("prompt") or ""):
            info["prompt"] = (
                f"{info.get('prompt', '')}\n\n补充要求：\n{extra}".strip()
                if info.get("prompt")
                else extra
            )
        info["prompt"] = (info.get("prompt") or "")[:_MAX_PROMPT]
        self._cache[key] = (now, info)
        if len(self._cache) > 24:
            oldest = min(self._cache, key=lambda item: self._cache[item][0])
            self._cache.pop(oldest, None)
        self._last = info
        if info.get("prompt"):
            self._hits += 1
        return info

    async def _resolve_from_astrbot(self, umo: str) -> dict:
        manager = getattr(self.context, "persona_manager", None)
        if manager is None:
            self._error = "当前 AstrBot 版本没有 persona_manager"
            return {"name": "", "prompt": "", "begin_dialogs": [], "source": ""}

        platform = umo.split(":")[0] if umo else ""
        resolver = getattr(manager, "resolve_selected_persona", None)
        if callable(resolver):
            try:
                result = resolver(umo=umo or "", platform_name=platform)
                result = await _maybe_await(result)
            except TypeError:
                result = None
            except Exception as exc:  # noqa: BLE001
                self._error = f"读取会话人格失败：{exc}"
                result = None
            if isinstance(result, tuple):
                persona = result[1] if len(result) > 1 else None
                if persona:
                    return self._shape(persona, "session")
                if len(result) > 2 and result[2]:
                    # AstrBot 给 WebChat 用了专门的默认提示词，退回默认人格更合适
                    pass

        default = getattr(manager, "get_default_persona_v3", None)
        if callable(default):
            try:
                persona = await _maybe_await(default(umo=umo or ""))
            except TypeError:
                try:
                    persona = await _maybe_await(default())
                except Exception as exc:  # noqa: BLE001
                    self._error = f"读取默认人格失败：{exc}"
                    persona = None
            except Exception as exc:  # noqa: BLE001
                self._error = f"读取默认人格失败：{exc}"
                persona = None
            if persona:
                return self._shape(persona, "default")

        by_id = getattr(manager, "get_persona_v3_by_id", None)
        persona_id = getattr(manager, "default_persona", "")
        if callable(by_id) and persona_id:
            try:
                persona = by_id(persona_id)
            except Exception:  # noqa: BLE001
                persona = None
            if persona:
                return self._shape(persona, "default")

        self._error = self._error or "没有读到人格（可能还没配置）"
        return {"name": "", "prompt": "", "begin_dialogs": [], "source": ""}

    @staticmethod
    def _shape(persona: Any, source: str) -> dict:
        def field(name: str, default: Any = "") -> Any:
            if isinstance(persona, dict):
                value = persona.get(name, default)
            else:
                value = getattr(persona, name, default)
            return default if value is None else value

        dialogs: list[dict] = []
        processed = field("_begin_dialogs_processed", [])
        raw = field("begin_dialogs", [])
        if isinstance(processed, list) and processed:
            for item in processed:
                if not isinstance(item, dict):
                    continue
                content = str(item.get("content") or "").strip()
                if not content:
                    continue
                dialogs.append({"role": str(item.get("role") or "user"), "content": content})
        elif isinstance(raw, list):
            # 老格式：一串字符串，偶数条，用户/助手交替
            turn = True
            for item in raw:
                content = str(item or "").strip()
                if not content:
                    continue
                dialogs.append({"role": "user" if turn else "assistant", "content": content})
                turn = not turn

        return {
            "name": str(field("name", "") or "").strip(),
            "prompt": str(field("prompt", "") or "").strip(),
            "begin_dialogs": dialogs[:_MAX_BEGIN],
            "source": source,
        }

    # ------------------------------------------------------------------ 状态
    def peek(self, umo: str = "") -> dict:
        """同步取一次人格（给状态页/自检用）。

        只有在当前线程没有运行中的事件循环时才真的去读；否则返回上一次的缓存，
        避免在协程里嵌套 ``asyncio.run`` 炸掉。
        """

        try:
            asyncio.get_running_loop()
        except RuntimeError:
            try:
                return asyncio.run(self.resolve(umo))
            except Exception as exc:  # noqa: BLE001
                self._error = f"读取人格失败：{exc}"
                return {}
        return self._last or {}

    def status(self) -> dict:
        with_error = self._error
        last = self._last or {}
        return {
            "mode": self.mode,
            "enabled": self.enabled,
            "name": last.get("name", ""),
            "source": last.get("source", ""),
            "chars": len(last.get("prompt") or ""),
            "begin_dialogs": len(last.get("begin_dialogs") or []),
            "hits": self._hits,
            "error": with_error,
        }


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value