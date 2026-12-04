#!/usr/bin/env python3
"""L3 真实用户操作测试（docs/test-spec-v1.md §4）。

像人一样在真实无头浏览器里操作控制台：首启设口令 → 登录 → 建渠道（表单）→
建车道/编辑成员链（UI）→ 建客户端密钥（表单）→ 试打台对话 → 查看日志 → 改系统设置。
每一步都由 UI 触发，再由后端回读佐证（写后回读）。

全程自包含：独立端口 + 独立 SQLite + 内置假上游 + 无头 Chromium（CDP）。
缺 chromium / websocket-client 时 SKIP（退出码 2），不包装成 PASS。

语言：Chromium 以 --lang=en-US 启动，并在首帧前把 i18next 的语言固定为 en，
使按钮文案确定是英文；所有点击仍同时匹配中英文，避免语言抖动导致漏点。
"""
import base64
import hashlib
import json
import os
import random
import shutil
import socket
import string
import subprocess
import sys
import time
import urllib.error
import urllib.request

try:
    import websocket
except ImportError:
    websocket = None

REPO = os.environ.get("PBR_REPO") or os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WORK = "/tmp/pbr-ui-journey"
STAMP = time.strftime("%Y%m%d-%H%M%S")
EVID = os.path.join(REPO, "verify", "e2e-ui", "run-%s.log" % STAMP)
SHOTS = os.path.join(REPO, "verify", "e2e-ui", "shots")
PW = "test123"
MODEL = "ui-model"
# 拖拽重排需要至少 3 个成员才能区分"拖到首位/末位"；成员唯一键是
# (渠道, 上游真名)，所以同一渠道的多个已声明模型即可组成 3 成员车道（ADR 0006）。
# 命名有两条硬约束：
#   ① **不得与 `ui-model` 互为子串**（`X-Served-By` 与页面文案都做包含匹配，
#      `ui-model` 是 `ui-model-2` 的前缀会让"命中谁"的断言假绿）；
#   ② **字母序必须排在 `ui-model` 之后**：试打台在无显式选择时回落到模型列表
#      首项（getModelFallback），而只有 `ui-model` 有车道——排到前面会让试打台
#      默认选中一个没车道的模型，请求 503（实测踩到）。
EXTRA_MODELS = ["ui-zeta-1", "ui-zeta-2"]
CHANNEL = "ui-channel"
KEYNAME = "ui-client"
SITE_NAME = "PBR-UI-Journey"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run(cmd, cwd=None, env=None):
    return subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)


def req(base, method, path, body=None, key=None, timeout=30):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(base + path, data=data, method=method)
    if data is not None:
        r.add_header("Content-Type", "application/json")
    if key:
        r.add_header("Authorization", "Bearer " + key)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read().decode()
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw}


def admin_key_of(password):
    return base64.b64encode(hashlib.sha256(password.encode()).digest()).decode()


def http_served_by(base, model, client_key, timeout=30):
    """发一次模型面请求并返回 X-Served-By 响应头（失败/503 时为 None）。

    design-v1 §4.1：X-Served-By 只出现在成功响应上，形态
    `channel=<id>:<name>, model=<upstream>`。这是"这次实际命中谁"的权威证据，
    比 attempts 链更直接（attempts 要等日志落库）。
    """
    if not client_key:
        return None
    data = json.dumps({"model": model, "messages": [{"role": "user", "content": "hi"}]}).encode()
    r = urllib.request.Request(base + "/v1/chat/completions", data=data, method="POST")
    r.add_header("Content-Type", "application/json")
    r.add_header("Authorization", "Bearer " + client_key)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.headers.get("X-Served-By")
    except urllib.error.HTTPError as e:
        return e.headers.get("X-Served-By")
    except Exception:
        return None


class CDP:
    def __init__(self, ws_url):
        self.ws = websocket.create_connection(ws_url, timeout=40)
        self.i = 1
        self.console_errors = []
        # 读响应时顺带收到的 CDP 事件先存这里：`Input.dragIntercepted` 会在
        # 拖拽过程中到达，若在读别的响应时被丢弃，拖拽链路就永远等不到它。
        self.events = []
        self.last_drag_debug = ""

    def send(self, method, params=None, timeout=30):
        mid = self.i
        self.i += 1
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        end = time.time() + timeout
        while time.time() < end:
            self.ws.settimeout(max(0.1, end - time.time()))
            try:
                raw = self.ws.recv()
            except Exception:
                break
            if not raw:
                continue
            d = json.loads(raw)
            if d.get("method") == "Runtime.exceptionThrown":
                self.console_errors.append(str(d["params"].get("exceptionDetails", {}).get("text", ""))[:240])
            if d.get("method") == "Runtime.consoleAPICalled" and d["params"].get("type") == "error":
                self.console_errors.append(" ".join(str(a.get("value", "")) for a in d["params"].get("args", []))[:240])
            if d.get("method"):
                self.events.append(d)
            if d.get("id") == mid:
                return d
        return {}

    def take_event(self, method, timeout=6.0):
        """取出并消费一条指定 CDP 事件；超时返回 None。"""
        end = time.time() + timeout
        while True:
            for idx, ev in enumerate(self.events):
                if ev.get("method") == method:
                    return self.events.pop(idx)
            if time.time() >= end:
                return None
            self.ws.settimeout(max(0.1, end - time.time()))
            try:
                raw = self.ws.recv()
            except Exception:
                continue
            if not raw:
                continue
            d = json.loads(raw)
            if d.get("method"):
                self.events.append(d)

    def val(self, expr, timeout=30):
        r = self.send("Runtime.evaluate", {"expression": expr, "returnByValue": True, "awaitPromise": True}, timeout=timeout)
        return ((r.get("result") or {}).get("result") or {}).get("value")

    def nav(self, url, wait=3.0):
        self.send("Page.navigate", {"url": url})
        time.sleep(wait)
        # SPA 首帧可能还没渲染：等到 body 有内容，避免选择器查空。
        for _ in range(20):
            if self.val("document.body && document.body.innerText.length>20", timeout=5):
                break
            time.sleep(0.5)

    def shot(self, name):
        try:
            r = self.send("Page.captureScreenshot", {"format": "png"})
            data = ((r.get("result") or {}).get("data"))
            if data:
                os.makedirs(SHOTS, exist_ok=True)
                with open(os.path.join(SHOTS, name + ".png"), "wb") as fh:
                    fh.write(base64.b64decode(data))
        except Exception:
            pass

    def click_at(self, x, y):
        """在视口坐标上做一次**真实鼠标点击**（press + release）。

        为什么不能用 JS 的 `el.click()`：Base UI 的 Menu 触发器在 `pointerdown`
        上打开菜单（不是 click），合成 click 不会触发它（实测：渠道行操作菜单
        永远打不开）。需要真实鼠标事件的交互一律走这里。
        """
        self.send("Input.dispatchMouseEvent", {
            "type": "mousePressed", "x": int(x), "y": int(y),
            "button": "left", "clickCount": 1,
        })
        time.sleep(0.05)
        self.send("Input.dispatchMouseEvent", {
            "type": "mouseReleased", "x": int(x), "y": int(y),
            "button": "left", "clickCount": 1,
        })
        time.sleep(0.1)

    def drag(self, src, dst, drop_after=False):
        """真实鼠标拖拽（HTML5 DnD）——不是合成 drop 事件。
        headless Chromium 下原生 DnD 需要 `Input.setInterceptDrags` 接管：
        按下并移动后浏览器发出 `Input.dragIntercepted`，再由调用方用
        `Input.dispatchDragEvent` 把 drag 数据投递到目标点，这样页面收到的是
        **真实的 dragstart/dragover/drop** 事件链，React 的 onDragStart/Over/Drop
        与 dataTransfer 都按真实路径工作。先在本机最小 HTML 上验证过该链路
        （A,B,C → C,A,B）。

        `drop_after=True` 时落点在目标行下半（插入到其后），否则上半（插入到其前）。
        """
        # 页面侧事件计数：用于区分"浏览器没发起 dragstart"与"CDP 没投递
        # dragIntercepted"——两者都表现为拖拽无效果，但修法完全不同。
        self.val(
            "(function(){window.__pbrDrag={start:0,over:0,drop:0};"
            "['dragstart','dragover','drop'].forEach(function(t){"
            "document.addEventListener(t,function(){window.__pbrDrag[t==='dragstart'?'start':(t==='dragover'?'over':'drop')]++;},true);});"
            "return 1;})()"
        )
        self.send("Input.setInterceptDrags", {"enabled": True})
        try:
            self.send("Input.dispatchMouseEvent", {
                "type": "mousePressed", "x": src["x"], "y": src["y"],
                "button": "left", "buttons": 1, "clickCount": 1})
            # 多步移动：浏览器需要若干 mouseMoved 才认定进入拖拽。
            # 每次移动后都检查 dragIntercepted——它可能在任意一步到达，
            # 且可能已被 send() 收进事件队列。
            data = None
            for frac in (0.35, 0.6, 0.85, 1.0):
                self.send("Input.dispatchMouseEvent", {
                    "type": "mouseMoved", "x": src["x"], "y": src["y"] + frac * 24,
                    "button": "left", "buttons": 1})
                ev = self.take_event("Input.dragIntercepted", timeout=1.5)
                if ev is not None:
                    data = ev["params"]["data"]
                    break
            if data is None:
                ev = self.take_event("Input.dragIntercepted", timeout=4)
                if ev is not None:
                    data = ev["params"]["data"]
            if data is None:
                self.last_drag_debug = "no dragIntercepted; page counters=%s" % (
                    self.val("JSON.stringify(window.__pbrDrag)"),)
                return False
            # 落点：上半 = before（插入到该行之前），下半 = after。
            offset = dst["h"] * 0.35 if drop_after else -dst["h"] * 0.35
            y = dst["y"] + offset
            for evt in ("dragEnter", "dragOver"):
                self.send("Input.dispatchDragEvent",
                          {"type": evt, "x": dst["x"], "y": y, "data": data})
                time.sleep(0.2)
            self.send("Input.dispatchDragEvent",
                      {"type": "drop", "x": dst["x"], "y": y, "data": data})
            time.sleep(0.4)
            self.last_drag_debug = "page counters=%s" % (
                self.val("JSON.stringify(window.__pbrDrag)"),)
            return True
        finally:
            self.send("Input.setInterceptDrags", {"enabled": False})

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass


# 点击/写入用 JS：全部走原生 setter + input/change 事件，React 受控组件才认。
JS_SET_BY_NAME = (
    "(function(){var el=document.querySelector('input[name=%s],textarea[name=%s]');"
    "if(!el) return false;var p=Object.getPrototypeOf(el);"
    "var d=Object.getOwnPropertyDescriptor(p,'value');"
    "if(d&&d.set){d.set.call(el,%s);}else{el.value=%s;}"
    "el.dispatchEvent(new Event('input',{bubbles:true}));"
    "el.dispatchEvent(new Event('change',{bubbles:true}));return true;})()"
)

JS_SET_SELECTOR = (
    "(function(){var el=document.querySelector(%s);if(!el) return false;"
    "var p=Object.getPrototypeOf(el);var d=Object.getOwnPropertyDescriptor(p,'value');"
    "if(d&&d.set){d.set.call(el,%s);}else{el.value=%s;}"
    "el.dispatchEvent(new Event('input',{bubbles:true}));"
    "el.dispatchEvent(new Event('change',{bubbles:true}));return true;})()"
)

# 在 [role=dialog] 范围内点击按钮（用于渠道弹窗底部提交，避免命中页面同名的列表按钮）。
JS_CLICK_DIALOG = (
    "(function(){var want=%s;var bs=[...document.querySelectorAll('[role=dialog] button')];"
    "for(var i=0;i<bs.length;i++){var s=(bs[i].textContent||'').trim();"
    "for(var j=0;j<want.length;j++){if(s===want[j]){bs[i].click();return s;}}}"
    "return false;})()"
)

# 精确匹配按钮文案（避免 "Save" 命中 "Save changes"/"Save Changes"）。
JS_CLICK_EXACT = (
    "(function(){var want=%s;var bs=[...document.querySelectorAll('button')];"
    "for(var i=0;i<bs.length;i++){var s=(bs[i].textContent||'').trim();"
    "for(var j=0;j<want.length;j++){if(s===want[j]){bs[i].click();return s;}}}"
    "return false;})()"
)

# 包含匹配（用于 "Create ChannelCreate" 这类含图标/响应式双文案的按钮）。
JS_CLICK_CONTAINS = (
    "(function(){var want=%s;var bs=[...document.querySelectorAll('button')];"
    "for(var i=0;i<bs.length;i++){var s=(bs[i].textContent||'').trim();"
    "for(var j=0;j<want.length;j++){if(s.indexOf(want[j])>=0){bs[i].click();return s;}}}"
    "return false;})()"
)

# 点击指定选择器命中的元素本身（不按文案找按钮）：用于打开下拉选择器的触发器。
JS_CLICK_SELECTOR = (
    "(function(){var el=document.querySelector(%s);if(!el) return false;el.click();return true;})()"
)

# 点击下拉选项（Base UI Select 的列表项，role=option 且经 portal 渲染），按文案包含匹配。
# 试打台的客户端密钥是**受控下拉选择器**（web/src/features/playground/components/input/
# playground-client-key-field.tsx），页面上不存在可写的文本输入框——必须"点开再点选"，
# 直接往触发器写 value 不会改变其状态（旧脚本写法在现行控制台上必然失败）。
JS_CLICK_OPTION_CONTAINS = (
    "(function(){var want=%s;var os=[...document.querySelectorAll('[role=option]')];"
    "for(var i=0;i<os.length;i++){var s=(os[i].textContent||'').trim();"
    "if(s.indexOf(want)>=0){os[i].click();return s;}}return false;})()"
)
# 渠道条目操作菜单按钮的视口坐标（配合真实鼠标点击 click_at 使用）。
#
# 两个必须点：① Base UI 的 Menu 在 pointerdown 上打开，合成 click 无效；② 渠道页
# 有表格/卡片两种布局（实测 L3 视口下是卡片布局），不能按 <tr> 定位——从"文本恰好
# 等于渠道名"的元素往上找最近的、含菜单按钮的容器，两种布局通吃（实测卡片布局下按钮在
# 名字元素上方第 8 层，故上限取 12）。
# 失败时返回 {err:...} 供日志定位（而不是静默 null）。
JS_ROW_MENU_RECT = (
    "(function(){var name=%s;var all=document.querySelectorAll('*');var target=null;"
    "for(var i=0;i<all.length;i++){var el=all[i];"
    "if(el.children.length===0&&(el.textContent||'').trim()===name){target=el;break;}}"
    "if(!target) return {err:'no-name-element'};"
    "var node=target;"
    "for(var d=0;d<12&&node;d++,node=node.parentElement){"
    "var btn=node.querySelector?node.querySelector('button[aria-haspopup=menu]'):null;"
    "if(btn){var r=btn.getBoundingClientRect();"
    "if(r.width>0&&r.height>0) return {x:r.left+r.width/2,y:r.top+r.height/2};}}"
    "return {err:'no-menu-button'};})()"
)

# 数据行内某个按钮的视口坐标：先按文案找到行（卡片/表格两种布局通吃），
# 再在行内找文本匹配的按钮。用于"行内详情按钮"这类真实鼠标点击。
JS_ROW_BUTTON_RECT = (
    "(function(){var row=%s;var want=%s;var all=document.querySelectorAll('*');var target=null;"
    "for(var i=0;i<all.length;i++){var el=all[i];"
    "if(el.children.length===0&&(el.textContent||'').trim()===row){target=el;break;}}"
    "if(!target) return {err:'no-row'};"
    "var node=target;"
    "for(var d=0;d<12&&node;d++,node=node.parentElement){"
    "var bs=node.querySelectorAll?node.querySelectorAll('button'):[];"
    "for(var j=0;j<bs.length;j++){var t=(bs[j].textContent||'').trim();"
    "for(var k=0;k<want.length;k++){if(t.indexOf(want[k])>=0){var r=bs[j].getBoundingClientRect();"
    "if(r.width>0&&r.height>0) return {x:r.left+r.width/2,y:r.top+r.height/2,text:t};}}}}"
    "return {err:'no-button'};})()"
)

# 菜单项的视口坐标（同上，真实鼠标点击用）。
JS_MENU_ITEM_RECT = (
    "(function(){var want=%s;var items=[...document.querySelectorAll('[role=menuitem]')];"
    "for(var i=0;i<items.length;i++){var s=(items[i].textContent||'').trim();"
    "for(var j=0;j<want.length;j++){if(s.indexOf(want[j])>=0){var r=items[i].getBoundingClientRect();"
    "return {x:r.left+r.width/2,y:r.top+r.height/2};}}}return null;})()"
)

# 按 aria-label 精确点击（编排器里的模型项按钮有首字符兜底图标，textContent 不可靠）。
JS_CLICK_ARIA = (
    "(function(){var name=%s;var bs=[...document.querySelectorAll('button[aria-label]')];"
    "for(var i=0;i<bs.length;i++){if(bs[i].getAttribute('aria-label')===name){bs[i].click();return true;}}"
    "return false;})()"
)

# 点选成员候选按钮：New lane / 成员链面板里以渠道名为按钮文案。
JS_CLICK_CHANNEL = (
    "(function(){var name=%s;var bs=[...document.querySelectorAll('button')];"
    "for(var i=0;i<bs.length;i++){if((bs[i].textContent||'').trim()===name){bs[i].click();return true;}}"
    "return false;})()"
)

# 编排器成员行的坐标（按行序返回）。定位完全靠**结构**，不靠 Tailwind 类名
# （类名是样式实现细节，改一次样式就失效）也不靠文案匹配
# （模型名可能互为子串，包含匹配会串行）。
#
# 锚点：每个成员行有且只有一个拖拽手柄 `[draggable]`（成员行的固有结构，不随
# 字段增删变化——上游真名输入框已被 ADR 0008 移除，不能再用它当锚点）。
# 从手柄向上找**最低的、同时含启停开关的祖先** —— 那就是行；再上一层是右栏面板
# （它含多个开关，故不会被选中）。
JS_MEMBER_ROWS = (
    "(function(){var rows=[];var seen=new Set();"
    "var handles=document.querySelectorAll('[draggable]');"
    "for(var i=0;i<handles.length;i++){var n=handles[i].parentElement;var row=null;"
    "while(n&&n!==document.body){"
    "if(n.querySelector('[role=switch]')){row=n;break;}"
    "n=n.parentElement;}"
    "if(row&&!seen.has(row)){seen.add(row);rows.push(row);}}"
    "return rows;})()"
)
JS_MEMBER_ROW_RECTS = (
    "(function(){return %s.map(function(d){var r=d.getBoundingClientRect();"
    "return {x:r.left+r.width/2,y:r.top+r.height/2,h:r.height};});})()" % JS_MEMBER_ROWS
)
# 拖拽**必须从手柄按下**：`draggable` 只挂在手柄上（整行 draggable 会让行内输入框
# 的文本选择失效），所以拖拽源坐标取手柄中心，落点坐标才取整行。
JS_MEMBER_HANDLE_RECTS = (
    "(function(){return %s.map(function(d){"
    "var s=d.querySelector('[draggable]');"
    "if(!s)return null;var r=s.getBoundingClientRect();"
    "return {x:r.left+r.width/2,y:r.top+r.height/2,h:r.height};});})()" % JS_MEMBER_ROWS
)
# 成员行的草稿顺序：按行序返回"该行文本里出现的第一个候选模型名"。
#
# 不读输入框值（上游真名输入框已随 ADR 0008 移除），也不依赖 i18n 文案——
# 直接把已知的候选模型名集合传给页面，在每行文本里找命中项。模型名互为子串时
# 由调用方保证候选集内无前缀关系（见 EXTRA_MODELS 的命名约束）。
JS_MEMBER_ROW_MODELS = (
    "(function(){var want=%s;var rows=%s;"
    "return rows.map(function(d){var t=d.textContent||'';"
    "for(var i=0;i<want.length;i++){if(t.indexOf(want[i])>=0)return want[i];}"
    "return '';});})()"
)
# 点击某成员行的启停开关：按"行文本含该模型名"定位行，再点行内开关。
# 不依赖开关 aria-label 的具体措辞（那随 i18n 与实现变化）。
JS_CLICK_MEMBER_SWITCH_BY_MODEL = (
    "(function(){var want=%s;var rows=%s;"
    "for(var i=0;i<rows.length;i++){var t=rows[i].textContent||'';"
    "if(t.indexOf(want)>=0){var sw=rows[i].querySelector('[role=switch]');"
    "if(sw){sw.click();return true;}}}"
    "return false;})()"
)


def js_set_by_name(name, value):
    return JS_SET_BY_NAME % (json.dumps(name), json.dumps(name), json.dumps(value), json.dumps(value))


def js_set_selector(selector, value):
    return JS_SET_SELECTOR % (json.dumps(selector), json.dumps(value), json.dumps(value))


def js_click_exact(texts):
    return JS_CLICK_EXACT % json.dumps(texts, ensure_ascii=False)


def js_click_contains(texts):
    return JS_CLICK_CONTAINS % json.dumps(texts, ensure_ascii=False)


def js_click_selector(selector):
    return JS_CLICK_SELECTOR % json.dumps(selector)


def js_click_option_contains(text):
    return JS_CLICK_OPTION_CONTAINS % json.dumps(text, ensure_ascii=False)


def js_row_menu_rect(row_text):
    return JS_ROW_MENU_RECT % json.dumps(row_text)


def js_menu_item_rect(texts):
    return JS_MENU_ITEM_RECT % json.dumps(texts, ensure_ascii=False)


def js_row_button_rect(row_text, texts):
    return JS_ROW_BUTTON_RECT % (json.dumps(row_text), json.dumps(texts, ensure_ascii=False))


def js_click_dialog(texts):
    return JS_CLICK_DIALOG % json.dumps(texts, ensure_ascii=False)


def js_click_channel(name):
    return JS_CLICK_CHANNEL % json.dumps(name)


def js_click_aria(name):
    return JS_CLICK_ARIA % json.dumps(name)


def js_member_row_rects():
    return JS_MEMBER_ROW_RECTS


def js_member_handle_rects():
    return JS_MEMBER_HANDLE_RECTS


def js_member_row_models(candidates):
    return JS_MEMBER_ROW_MODELS % (json.dumps(list(candidates)), JS_MEMBER_ROWS)


def js_click_member_switch_by_model(model):
    return JS_CLICK_MEMBER_SWITCH_BY_MODEL % (json.dumps(model), JS_MEMBER_ROWS)



def main():
    if websocket is None:
        print(json.dumps({"skipped": "python websocket-client 未安装"}))
        return 2
    chrome = shutil.which("chromium") or shutil.which("chromium-browser") or shutil.which("google-chrome")
    if not chrome:
        print(json.dumps({"skipped": "未找到 chromium"}))
        return 2

    os.makedirs(os.path.dirname(EVID), exist_ok=True)
    logfh = open(EVID, "w")

    def log(msg=""):
        print(msg)
        logfh.write(msg + "\n")
        logfh.flush()

    PASS = {"n": 0}
    FAIL = {"n": 0}

    def note(msg):
        # 非计分备注：记录已确认但不阻断 L3 的产品缺口/事实，不掩盖为 PASS。
        log("  NOTE: " + msg)

    def check(desc, ok, detail=""):
        if ok:
            log("  PASS: " + desc)
            PASS["n"] += 1
        else:
            log("  FAIL: " + desc + (" | " + str(detail)[:300] if detail else ""))
            FAIL["n"] += 1

    log("=== L3 真实用户操作测试 @ %s ===" % STAMP)

    procs = []
    cdp = None
    try:
        log("--- 0) 构建（控制台 + 网关 + 假上游）")
        b = run(["pnpm", "build"], cwd=os.path.join(REPO, "web"))
        if b.returncode:
            log("FAIL: 控制台构建\n" + b.stderr[-800:])
            return 1
        # 构建产物校验：index.html 必须引用真实入口（占位页不含 /static/）。
        try:
            with open(os.path.join(REPO, "web", "dist", "index.html"), encoding="utf-8") as fh:
                if "/static/" not in fh.read():
                    log("FAIL: web/dist/index.html 不是真实控制台入口（缺 /static/）")
                    return 1
        except OSError as exc:
            log("FAIL: 无法读取 web/dist/index.html: %s" % exc)
            return 1
        b1 = run(["go", "build", "-o", WORK + "/pbr", "."], cwd=REPO)
        b2 = run(["go", "build", "-o", WORK + "/fakeupstream", "./internal/testutil/fakeupstream/cmd/fakeupstream"], cwd=REPO)
        if b1.returncode or b2.returncode:
            log("FAIL: go build\n" + (b1.stderr + b2.stderr)[-800:])
            return 1
        # 构建会把 web/dist/index.html 改写：跑完恢复（tracked 产物）
        run(["git", "checkout", "--", "web/dist/index.html"], cwd=REPO)

        up_port, port = free_port(), free_port()
        up_key = "sk-ui-" + "".join(random.choice(string.ascii_lowercase) for _ in range(10))
        up = subprocess.Popen([WORK + "/fakeupstream", "-addr", "127.0.0.1:%d" % up_port,
                               "-require-key", up_key, "-log", WORK + "/upstream.log"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        procs.append(up)
        env = {**os.environ, "PORT": str(port), "PBR_BIND": "127.0.0.1", "GIN_MODE": "release",
               "SESSION_SECRET": "ui-session", "CRYPTO_SECRET": "ui-crypto",
               "SQLITE_PATH": WORK + "/pbr.db?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate"}
        pbr = subprocess.Popen([WORK + "/pbr"], cwd=WORK, env=env,
                               stdout=open(WORK + "/pbr.log", "w"), stderr=subprocess.STDOUT)
        procs.append(pbr)
        base = "http://127.0.0.1:%d" % port
        up_base = "http://127.0.0.1:%d" % up_port

        log("--- 1) 等待就绪")
        ok = False
        for _ in range(60):
            try:
                s, _b = req(base, "GET", "/api/v1/health", timeout=3)
                if s == 200:
                    ok = True
                    break
            except Exception:
                pass
            time.sleep(0.5)
        check("服务起得来", ok)
        if not ok:
            log("FAIL: 未就绪"); return 1

        # 启动 chromium：--lang=en-US 让文案确定是英文（点击仍兼容中文）。
        # `--window-size` 必须显式给足高度：编排器弹窗是固定档位（xl = 86vh/720px），
        # headless 默认视口只有 600px 高，成员列表会被裁到页脚之下——手柄落在可视区外，
        # elementFromPoint 命中的是页脚，浏览器根本不发 dragstart（实测踩到）。
        cdp_port = free_port()
        proc = subprocess.Popen([chrome, "--headless", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
                                 "--no-first-run", "--no-default-browser-check", "--lang=en-US", "--accept-lang=en-US",
                                 "--window-size=1600,1200",
                                 "--remote-debugging-port=%d" % cdp_port, "--remote-allow-origins=*",
                                 "--user-data-dir=" + WORK + "/profile", "about:blank"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        procs.append(proc)
        ws_url = ""
        for _ in range(80):
            try:
                for t in json.loads(urllib.request.urlopen("http://127.0.0.1:%d/json/list" % cdp_port, timeout=5).read()):
                    if t.get("type") == "page":
                        ws_url = t["webSocketDebuggerUrl"]
                        break
                if ws_url:
                    break
            except Exception:
                pass
            time.sleep(0.5)
        if not ws_url:
            log("FAIL: DevTools 未就绪"); return 1
        cdp = CDP(ws_url)
        cdp.send("Runtime.enable"); cdp.send("Page.enable")

        def wait_for(expr, timeout=20):
            end = time.time() + timeout
            while time.time() < end:
                try:
                    if cdp.val(expr, timeout=5):
                        return True
                except Exception:
                    pass
                time.sleep(0.4)
            return False

        # 固定界面语言为英文：i18next 先读 localStorage['i18nextLng']。
        # 必须在任何页面渲染出可点按钮之前设置，避免中文文案漏点。
        cdp.nav(base + "/setup", wait=3)
        cdp.val("localStorage.setItem('i18nextLng','en')")

        # ---- 用户动作 1：首启设口令 ----
        log("")
        log("=== 用户动作 1：首启设口令（/setup 表单）===")
        # 根路径是公开首页（不自动跳转）；首启真实入口是 /setup。
        cdp.nav(base + "/", wait=3)
        check("公开首页可访问（未初始化）", "PowerBarRations" in (cdp.val("document.body.innerText") or ""), cdp.val("location.pathname"))
        cdp.nav(base + "/setup", wait=3)
        at_setup = wait_for("location.pathname.indexOf('/setup')===0", 20)
        check("首启进入 /setup", at_setup, cdp.val("location.pathname"))
        cdp.val(js_set_by_name("password", PW))
        cdp.val(js_set_by_name("confirmPassword", PW))
        time.sleep(0.4)
        clicked = cdp.val(js_click_exact(["Initialize", "初始化"]))
        check("设口令提交按钮可点（Initialize/初始化）", bool(clicked), clicked)
        # 设口令成功后控制台先展示"一次性管理密钥"面板，点"Continue to console"才进控制台。
        check("设口令成功（出现一次性管理密钥面板）",
              wait_for("document.body.innerText.indexOf('Setup complete')>=0 || document.body.innerText.indexOf('初始化完成')>=0", 25),
              cdp.val("document.body.innerText.slice(0,120)"))
        cdp.val(js_click_exact(["Continue to console", "进入控制台"]))
        check("进入控制台", wait_for("location.pathname.indexOf('/overview')===0 || location.pathname.indexOf('/dashboard')===0", 25), cdp.val("location.pathname"))
        cdp.shot("01-setup")
        no_ls = cdp.val("!JSON.stringify(Object.keys(localStorage)).match(/admin_key|管理密钥|token/i)")
        check("localStorage 无管理密钥", no_ls, cdp.val("JSON.stringify(Object.keys(localStorage))"))

        admin_key = admin_key_of(PW)

        # SSRF 守卫（M4 T4.2）默认拒绝内网出站目标；本旅程全程使用 127.0.0.1
        # 假上游，必须在建渠道前显式放行，否则表单保存会被 400 invalid_base_url 拒绝。
        req(base, "PUT", "/api/v1/system/options",
            {"allow_private_upstream": True}, key=admin_key)

        # ---- 用户动作 2：登出/登录 ----
        log("")
        log("=== 用户动作 2：登出并用口令登录（/sign-in 表单）===")
        cdp.val("fetch('/api/v1/auth/logout',{method:'POST',credentials:'same-origin'}).then(function(){return 1;})")
        time.sleep(1)
        cdp.nav(base + "/sign-in", wait=3)
        check("登出后停在 /sign-in", cdp.val("location.pathname") == "/sign-in", cdp.val("location.pathname"))
        cdp.val(js_set_by_name("password", "wrong-password"))
        cdp.val(js_click_exact(["Sign in", "登录"]))
        time.sleep(2)
        still = cdp.val("location.pathname") == "/sign-in"
        check("错误口令被拒（仍在 /sign-in）", still, cdp.val("location.pathname"))
        cdp.val(js_set_by_name("password", PW))
        cdp.val(js_click_exact(["Sign in", "登录"]))
        check("正确口令登录进入控制台", wait_for("location.pathname.indexOf('/overview')===0 || location.pathname.indexOf('/dashboard')===0", 25), cdp.val("location.pathname"))
        cdp.shot("02-signin")

        # ---- 用户动作 3：新建渠道（表单）----
        log("")
        log("=== 用户动作 3：新建渠道（渠道管理 → Create Channel 表单）===")
        cdp.nav(base + "/channels", wait=4)
        check("进入 /connections/channels", cdp.val("location.pathname") == "/connections/channels", cdp.val("location.pathname"))
        cdp.val(js_click_contains(["Create Channel", "创建渠道"]))
        check("渠道弹窗打开", wait_for("!!document.querySelector('[role=dialog] input[name=\"name\"]')", 15))
        cdp.val(js_set_by_name("name", CHANNEL))
        cdp.val(js_set_by_name("base_url", up_base))
        cdp.val(js_set_by_name("key", up_key))
        # 模型：Models 区的文本框（placeholder 形如 "Model name (...)"）填名后点 Add。
        # 连加 3 个模型：成员唯一键是 (渠道, 上游真名)，同一渠道的多个模型即可
        # 组成 3 成员车道，供后面的拖拽重排路径使用（ADR 0006）。
        for m in [MODEL] + EXTRA_MODELS:
            cdp.val("(function(){var ins=[...document.querySelectorAll('[role=dialog] input,[role=dialog] textarea')];"
                    "var el=ins.filter(function(x){return /Model name|模型名/i.test(x.placeholder||'');})[0];"
                    "if(!el)return false;var p=Object.getPrototypeOf(el);var d=Object.getOwnPropertyDescriptor(p,'value');"
                    "if(d&&d.set)d.set.call(el,%s);else el.value=%s;"
                    "el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true;})()" % (json.dumps(m), json.dumps(m)))
            time.sleep(0.4)
            cdp.val(js_click_dialog(["Add", "添加"]))
            time.sleep(0.5)
        time.sleep(0.6)
        cdp.shot("03-channel-form")
        cdp.val(js_click_dialog(["Create Channel", "创建渠道"]))
        time.sleep(3)
        s, ch = req(base, "GET", "/api/v1/channels/" + CHANNEL, key=admin_key)
        check("回读渠道存在且 models 含 ui-model", s == 200 and MODEL in (ch.get("models") or []), (s, ch))
        check("回读渠道声明了 3 个模型（拖拽用例的成员来源）",
              s == 200 and all(m in (ch.get("models") or []) for m in [MODEL] + EXTRA_MODELS),
              ch.get("models"))
        cdp.shot("04-channel-created")

        # ---- 用户动作 4：建车道（路由页只列真实车道，ADR 0007）----
        log("")
        log("=== 用户动作 4：在路由页新建车道并保存 ===")
        cdp.nav(base + "/routes", wait=4)
        check("进入 /routes", cdp.val("location.pathname") == "/routes", cdp.val("location.pathname"))
        # ui-model 已被渠道声明但未配车道：按 ADR 0007 不出现「未配车道」卡片。
        routes_body = cdp.val("document.body.innerText") or ""
        check("路由页不出现渠道声明但未配车道的模型（ADR 0007）",
              MODEL not in routes_body,
              routes_body[-300:])
        # 新建入口是页头「New lane」；路由键手工输入。
        cdp.val(js_click_exact(["New lane", "新建车道", "Create lane"]))
        check("两栏编排器打开（左栏出现渠道折叠项）",
              wait_for("(function(){var bs=[...document.querySelectorAll('button')];return bs.some(function(b){return (b.textContent||'').trim().indexOf(%s)>=0;});})()" % json.dumps(CHANNEL), 15),
              cdp.val("document.body.innerText.slice(-400)"))
        # 路由键（新建时可编辑）；未配车道时成员列表为空，必须手工加入成员。
        cdp.val(js_set_selector("#lane-route-key", MODEL))
        time.sleep(0.4)
        # 展开渠道（折叠项文案是"渠道名+模型数"，用包含匹配），点模型项加入右栏。
        picked = cdp.val(js_click_contains([CHANNEL]))
        check("展开渠道折叠项", bool(picked), picked)
        time.sleep(0.5)
        picked_model = cdp.val(js_click_aria(MODEL))
        check("点选模型加入成员", bool(picked_model), picked_model)
        time.sleep(0.6)
        cdp.shot("05-lane-dialog")
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)
        s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        check("回读车道已固化且可路由", s == 200 and route.get("routable") is True, (s, route))
        # 保存后该车道出现在路由页。
        cdp.nav(base + "/routes", wait=4)
        check("路由页出现新车道",
              wait_for("document.body.innerText.indexOf(%s)>=0" % json.dumps(MODEL), 15),
              cdp.val("document.body.innerText.slice(-300)"))
        # 删除车道后卡片立即消失（ADR 0007：删车道 = 卡片消失，不再退回未配车道占位）。
        cdp.val(js_click_exact(["Delete lane", "删除车道"]))
        time.sleep(1.2)
        cdp.val(js_click_exact(["Remove lane", "删除车道"]))
        time.sleep(3)
        cdp.nav(base + "/routes", wait=4)
        routes_after = cdp.val("document.body.innerText") or ""
        check("删除车道后卡片从路由页消失（ADR 0007）",
              MODEL not in routes_after,
              routes_after[-300:])
        # 重新建回车道，供后续试打台/日志动作使用。
        cdp.val(js_click_exact(["New lane", "新建车道"]))
        wait_for("!!document.querySelector('#lane-route-key')", 15)
        cdp.val(js_set_selector("#lane-route-key", MODEL))
        time.sleep(0.4)
        cdp.val(js_click_contains([CHANNEL]))
        time.sleep(0.5)
        cdp.val(js_click_aria(MODEL))
        time.sleep(0.5)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)
        s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        check("车道已重建可路由", s == 200 and route.get("routable") is True, (s, route))

        # ---- 用户动作 5：新建客户端密钥（表单）----
        log("")
        log("=== 用户动作 5：令牌页新建客户端密钥（表单）===")
        cdp.nav(base + "/keys", wait=4)
        cdp.val(js_click_contains(["Create API Key", "创建 API 密钥"]))
        check("密钥抽屉打开", wait_for("!!document.querySelector('input[name=\"name\"]')", 15))
        cdp.val(js_set_by_name("name", KEYNAME))
        time.sleep(0.4)
        cdp.shot("06-key-form")
        cdp.val(js_click_exact(["Save changes", "Save Changes", "保存更改"]))
        time.sleep(3)
        s, keys = req(base, "GET", "/api/v1/keys", key=admin_key)
        names = [k.get("name") for k in (keys.get("items") or [])]
        check("回读密钥列表含 ui-client", s == 200 and KEYNAME in names, (s, names))
        s, kd = req(base, "GET", "/api/v1/keys/" + KEYNAME, key=admin_key)
        client_key = kd.get("key") if isinstance(kd, dict) else None
        check("回读密钥明文可用（token-spec §3.3）", bool(client_key), kd)
        cdp.shot("07-key-created")

        # ---- 用户动作 6：试打台对话 ----
        log("")
        log("=== 用户动作 6：试打台发一次对话 ===")
        cdp.nav(base + "/playground", wait=4)
        check("进入 /playground", cdp.val("location.pathname").startswith("/playground"), cdp.val("location.pathname"))
        if client_key:
            # 客户端密钥是**下拉选择器**（Base UI Select）：点开触发器 → 点选本脚本刚建的密钥。
            # 不能像文本输入那样写 value——那样 Send 会报"Fill in a client key"。
            cdp.val(js_click_selector("#playground-client-key"))
            time.sleep(0.8)
            check("密钥下拉已打开（选项渲染）", bool(cdp.val(js_click_option_contains(KEYNAME))))
            time.sleep(0.4)
            # 消息框是受控 textarea（data-slot=input-group-control），按原生 setter + input 事件写入。
            cdp.val(js_set_selector("textarea[data-slot=input-group-control]", "你好"))
            time.sleep(0.4)
            cdp.val(js_click_contains(["Send", "发送"]))
            time.sleep(6)
            body = cdp.val("document.body.innerText") or ""
            check("试打台页面出现回复（pong）", "pong" in body.lower(), body[-300:])
            # ui-spec §6.8 / test-spec §4 行 6：试打台必须展示实际命中的上游 X-Served-By。
            # 展示文案是 i18n 的 "Served by: {{servedBy}}"（zh 为"实际服务：…"）。
            check("试打台展示 X-Served-By（实际命中的上游）",
                  ("Served by" in body) or ("实际服务" in body), body[-300:])
        else:
            check("试打台页面出现回复（pong）", False, "无客户端密钥")
        cdp.shot("08-playground")

        # ---- 用户动作 7：查看请求日志 ----
        log("")
        log("=== 用户动作 7：请求日志页出现该请求 ===")
        cdp.nav(base + "/logs/requests", wait=5)
        body = cdp.val("document.body.innerText") or ""
        check("日志页可见 ui-model", MODEL in body, body[-300:])
        cdp.shot("09-logs")

        # ---- 用户动作 7a：用量视图（客户端 / 会话 / 请求详情）----
        # 2026-12-02 IA 收敛：/logs/sessions 与 /logs/context 已删除，
        # 会话改为使用日志页的 ?session= 过滤，上下文并入行展开详情。
        log("")
        log("=== 用户动作 7a：用量视图（客户端 / 会话 / 请求详情）===")
        # 列表列：客户端/会话（PBR-only 列）。
        body = cdp.val("document.body.innerText") or ""
        check("请求日志出现客户端列", "client" in body.lower(), body[-300:])
        check("请求日志出现会话列", "session" in body.lower(), body[-300:])

        # 从最新一条日志取会话，深链按会话过滤使用日志。
        s, recent = req(base, "GET", "/api/v1/logs?limit=5", key=admin_key)
        recent_items = recent.get("items") or []
        session_key = next((x.get("session_key") for x in recent_items if x.get("session_key")), "")
        check("请求日志已归属会话（session_key 非空）", s == 200 and bool(session_key), recent_items[:1])

        cdp.nav(base + "/logs/requests?session=" + session_key, wait=6)
        body = cdp.val("document.body.innerText") or ""
        search = cdp.val("location.search") or ""
        check("会话深链写入 ?session= 过滤",
              ("session=" + session_key) in search, search)
        check("会话过滤后列表仍显示请求模型", MODEL in body, body[-400:])
        cdp.shot("09b-session-filter")

        # 表格 Details 列的展开按钮 aria-label 为 Expand/展开；详情复用
        # PBRLogDetailsContent，含 Context window 卡片。
        cdp.val(js_click_selector('button[aria-label="Expand"], button[aria-label="展开"]'))
        time.sleep(2)
        body = cdp.val("document.body.innerText") or ""
        check("展开请求后出现请求详情",
              "Request Details" in body or "请求详情" in body, body[-500:])
        check("请求详情含上下文窗口",
              "Context window" in body or "上下文窗口" in body, body[-500:])
        cdp.shot("09c-request-details")

        # 概览：缓存命中率 / 客户端分布 / 用量日历。
        cdp.nav(base + "/overview", wait=6)
        body = cdp.val("document.body.innerText") or ""
        check("概览出现用量洞察", "Usage insights" in body or "用量洞察" in body, body[-400:])
        check("概览出现缓存命中率", "Cache hit rate" in body or "缓存命中率" in body, body[-400:])
        check("概览出现用量日历", "Usage calendar" in body or "用量日历" in body, body[-400:])
        check("概览不再渲染实时路由卡",
              cdp.val("document.querySelector('section[aria-label=\"Live routing\"]') === null"),
              body[:300])
        cdp.shot("09d-overview-insights")

        # ---- 用户动作 7a3：实时路由单页（车道/成员平铺 + 渠道速度内联）----
        log("")
        log("=== 用户动作 7a3：实时路由（车道/成员平铺 + 速度内联）===")
        cdp.nav(base + "/live-routing", wait=6)
        body = cdp.val("document.body.innerText") or ""
        check("实时路由可从菜单进入",
              (cdp.val("location.pathname") == "/live-routing")
              and ("Live routing" in body or "实时路由" in body), cdp.val("location.pathname"))
        check("实时路由独立页渲染车道平铺", MODEL in body, body[-500:])
        # 2026-12-03 用户裁决：渠道状态共享，探活只在卡头出现一次，车道行不再各放按钮。
        check("探活只在卡片头部出现一次，车道行没有单独探活",
              cdp.val("(() => {"
                      " const section=document.querySelector('section[aria-label=\"Live routing\"]');"
                      " if(!section) return false;"
                      " const buttons=[...section.querySelectorAll('button')].filter(b=>"
                      "   (b.textContent||'').includes('Probe now') || (b.textContent||'').includes('立即探活'));"
                      " const laneButtons=[...document.querySelectorAll('[data-lane-row] button')];"
                      " return buttons.length===1 && laneButtons.length===0; })()"),
              body[-600:])
        # 2026-12-04 精简：渠道卡片网格；不画网关/连线，也不保留左列车道。
        check("渠道卡片网格渲染（一个渠道一张卡）",
              cdp.val("(() => {"
                      " const cards=[...document.querySelectorAll('[data-channel-card]')];"
                      " if(cards.length===0) return false;"
                      " const keys=cards.map(c=>c.getAttribute('data-channel-card'));"
                      " return new Set(keys).size===keys.length; })()"),
              body[-700:])
        check("卡片样式表达状态（6 档之一）",
              cdp.val("(() => {"
                      " const tones=['serving','ready','warning','fault','off','unknown'];"
                      " const cards=[...document.querySelectorAll('[data-channel-card]')];"
                      " return cards.length>0 && cards.every(c=>tones.includes(c.getAttribute('data-channel-tone'))); })()"),
              body[-700:])
        check("渠道卡内列出模型并带 6 档状态徽章",
              cdp.val("(() => {"
                      " const cards=[...document.querySelectorAll('[data-channel-card]')];"
                      " if(cards.length===0) return false;"
                      " return cards.every(c => c.querySelector('[data-channel-status]'))"
                      "   && cards.every(c => c.querySelectorAll('[data-channel-model]').length >= 1); })()"),
              body[-700:])
        check("不再有车道行/网关/连线",
              cdp.val("(() => {"
                      " const section=document.querySelector('section[aria-label=\"Live routing\"]');"
                      " if(!section) return false;"
                      " return section.querySelectorAll('[data-lane-row]').length===0"
                      "   && section.querySelectorAll('[data-member-wire]').length===0"
                      "   && section.querySelectorAll('[data-lane-wire]').length===0; })()"),
              body[-700:])
        # 性能契约：页面 SVG 只允许图标，不得有滤镜或 SMIL 动画。
        check("页面不使用 SVG 滤镜与 SMIL 动画",
              cdp.val("(() => {"
                      " const section=document.querySelector('section[aria-label=\"Live routing\"]');"
                      " if(!section) return false;"
                      " return section.querySelectorAll('filter, animateMotion, animate').length===0; })()"),
              body[-700:])
        check("实时路由页只出现一次页面标题",
              cdp.val("[...document.querySelectorAll('h2')].filter(e=>e.textContent.trim()==='Live routing'||e.textContent.trim()==='实时路由').length === 1"),
              body[:300])
        # 渠道速度内联在卡片；独立「渠道速度」面板整体取消。
        check("实时路由不再有独立渠道速度面板",
              cdp.val("document.querySelector('section[aria-label=\"Channel speed\"]') === null"),
              body[-700:])
        check("渠道卡带 30s 输出速度（窗口无流量时为 —）",
              cdp.val("(() => { const cards=[...document.querySelectorAll('[data-channel-card]')];"
                      " if(cards.length===0) return false;"
                      " return cards.every(c => c.querySelector('[data-channel-speed]')); })()"),
              body[-700:])
        check("实时仪表盘不再独立为菜单入口",
              cdp.val("![...document.querySelectorAll('button,a')].some(e=>['Live dashboard','实时仪表盘'].includes((e.textContent||'').trim()))"),
              body[:300])
        # 顶栏收口（ui-spec-v2 §10）：游乐场与搜索只留图标，文字进 aria-label。
        check("顶栏游乐场与搜索已图标化",
              cdp.val("(() => {"
                      " const els=[...document.querySelectorAll('a,button')];"
                      " const pl=els.find(e=>(e.getAttribute('aria-label')||'')==='Playground');"
                      " const se=els.find(e=>(e.getAttribute('aria-label')||'')==='Search');"
                      " if(!pl || !se) return false;"
                      " const txt=e=>{const t=(e.textContent||'').replace(/[⌘K\\s]/g,'');return t.length===0;};"
                      " return txt(pl) && txt(se); })()"),
              body[:300])

        # 2026-12-02 二次重做（ui-spec-v2 §实时路由）：装配顺序是
        # 车道平铺 → 成员平铺 → 路由故事（全宽纯文本）→ 实时请求列表（全宽）。
        check("实时路由出现实时请求列表",
              cdp.val("document.querySelector('section[aria-label=\"Requests\"]') !== null"),
              body[-900:])
        check("实时请求列表有范围/分组两组切换（指标不再是筛选项）",
              cdp.val("(() => { const s=document.querySelector('section[aria-label=\"Requests\"]');"
                      " if(!s) return false; const g=[...s.querySelectorAll('[role=group]')]"
                      ".map(e=>e.getAttribute('aria-label'));"
                      " return g.includes('Range') && g.includes('Group by') && !g.includes('Metric'); })()"),
              body[-900:])
        # 延迟 / Token / 缓存命中 / 费用 四列同屏（2026-12-03 用户裁决）。
        check("实时请求列表四指标同时显示",
              cdp.val("(() => { const s=document.querySelector('section[aria-label=\"Requests\"]');"
                      " if(!s) return false; const t=s.textContent||'';"
                      " return ['Latency','Tokens','Cache hit','Cost'].every(k=>t.includes(k))"
                      " || ['延迟','Token','缓存命中','费用'].every(k=>t.includes(k)); })()"),
              body[-900:])
        check("实时请求列表标出显示条数（不是保留量）",
              "Showing the latest" in body or "显示最近" in body, body[-900:])
        # 试打台已经发过一次请求，所以「实时」范围必有至少一行；故事区讲最新那条。
        # 行带 data-request-id（范围/分组/指标三组也是 aria-pressed 按钮，不能用它定位）。
        check("实时请求列表至少一行（试打台那次请求）",
              cdp.val("(() => { const s=document.querySelector('section[aria-label=\"Requests\"]');"
                      " return s ? s.querySelectorAll('button[data-request-id]').length > 0 : false; })()"),
              body[-900:])
        check("实时路由出现「最近一个请求是怎么路由的」故事区",
              ("How the last request was routed" in body)
              or ("最近一个请求是怎么路由的" in body), body[-900:])
        # 归属联动（用户明确要的观察面）：该请求的渠道卡标成「回答了这个请求」。
        # 卡面把徽章收成图标，文案在 aria-label（读屏/悬浮可取）。
        check("渠道卡标出回答了这个请求的渠道",
              cdp.val("document.querySelector('[data-channel-answered]') !== null"),
              body[-900:])
        check("归属标记带无障碍文案",
              cdp.val("(() => { const el=document.querySelector('[data-channel-answered] [aria-label]');"
                      " return !!el && (el.getAttribute('aria-label')||'').length > 0; })()"),
              body[-900:])
        # 故事区断言全部限定在该 section 内：`MODEL in body` 会被页头/车道行的
        # 同名路由键满足，证明不了故事区讲了什么。
        STORY = ("[...document.querySelectorAll('section')]"
                 ".find(e=>(e.getAttribute('aria-label')||'').startsWith('How the'))")
        check("路由故事讲出请求模型与车道",
              cdp.val("(() => { const s=%s; if(!s) return false;"
                      " const t=s.textContent||'';"
                      " return t.includes('requested') && t.includes('served by')"
                      " && /#\\d+/.test(t) && s.querySelectorAll('ol > li').length >= 2; })()"
                      % STORY),
              body[-900:])
        # 归属必须落在「真正回答该请求的渠道」上，不是随便哪个渠道：
        # 成功尝试行的 `channel/model` 必须以回答卡片的 data-channel-card 开头。
        check("回答徽章标在实际回答的渠道上",
              cdp.val("(() => { const s=%s;"
                      " if(!s) return false;"
                      " const ok=[...s.querySelectorAll('[data-attempt-status=success]')];"
                      " if(ok.length===0) return false;"
                      " const want=ok[ok.length-1].getAttribute('data-attempt-member');"
                      " const answered=document.querySelector('[data-channel-answered]');"
                      " if(!want || !answered) return false;"
                      " const channel=answered.getAttribute('data-channel-card');"
                      " return !!channel && want.startsWith(channel + '/'); })()" % STORY),
              body[-900:])
        # 一次请求只可能由一个渠道回答：回答标记最多一个。
        check("回答标记只落在一个渠道卡上",
              cdp.val("document.querySelectorAll('[data-channel-answered]').length <= 1"),
              body[-900:])
        # 版式收口：路由故事在请求列表之前且同宽（真实浏览器量，class 证明不了）。
        check("路由故事在请求列表之前且同宽",
              cdp.val("(() => { const s=%s;"
                      " const l=document.querySelector('section[aria-label=\"Requests\"]');"
                      " if(!s || !l) return false;"
                      " const before=(s.compareDocumentPosition(l) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;"
                      " const sw=s.getBoundingClientRect().width, lw=l.getBoundingClientRect().width;"
                      " return before && Math.abs(sw - lw) < 2; })()" % STORY),
              body[-900:])
        # 点选最后一行（不是第一行）：固定态必须精确写入该行的 id。
        pinned_id = cdp.val("(() => { const s=document.querySelector('section[aria-label=\"Requests\"]');"
                            " if(!s) return null;"
                            " const rows=[...s.querySelectorAll('button[data-request-id]')];"
                            " const last=rows[rows.length-1]; if(!last) return null;"
                            " const id=last.getAttribute('data-request-id'); last.click(); return id; })()")
        time.sleep(1.5)
        body = cdp.val("document.body.innerText") or ""
        check("点选请求后故事区切换到该请求",
              "How the request at" in body, body[-900:])
        check("点选请求后出现「回到最新」",
              ("Back to latest" in body) or ("回到最新" in body), body[-900:])
        check("点选请求写入该行的 ?log= 深链",
              bool(pinned_id) and ("log=%s" % pinned_id) in (cdp.val("location.search") or ""),
              (pinned_id, cdp.val("location.search")))
        cdp.val("(() => { const b=[...document.querySelectorAll('button')]"
                ".find(e=>['Back to latest','回到最新'].includes((e.textContent||'').trim())); if(b) b.click(); })()")
        time.sleep(1.2)
        check("回到最新后 ?log= 被清除",
              "log=" not in (cdp.val("location.search") or ""), cdp.val("location.search"))
        cdp.shot("09e-live-requests")
        s, speed = req(base, "GET", "/api/channel-speed", key=admin_key)
        rows = {row.get("channel"): row for row in (speed.get("items") or [])} if isinstance(speed, dict) else {}
        row = rows.get(CHANNEL) or {}
        check("渠道速度 API 返回该渠道干净样本",
              s == 200 and row.get("requests", 0) > 0 and row.get("tps_samples", 0) > 0,
              row)
        check("渠道速度 API 返回渠道整体输出速度",
              s == 200 and row.get("output_tokens_per_second", 0) > 0, row)
        cdp.shot("09e-live-routing-speed")

        # 模型目录：上下文窗口可编辑/展示。
        cdp.nav(base + "/system-settings/catalog", wait=5)
        body = cdp.val("document.body.innerText") or ""
        check("模型目录出现上下文窗口列",
              "context window" in body.lower() or "上下文窗口" in body, body[-400:])

        # ---- 用户动作 7a2：隐私脱敏页（设置/预览/命中记录）----
        log("")
        log("=== 用户动作 7a2：隐私脱敏页（设置/预览/命中记录）===")
        cdp.nav(base + "/logs/masking", wait=6)
        body = cdp.val("document.body.innerText") or ""
        check("脱敏页可从菜单进入", "Masking" in body or "脱敏" in body, body[-400:])
        check("脱敏设置卡可见", "Privacy masking" in body or "隐私脱敏" in body, body[-400:])
        check("脱敏页显示是否已启用",
              cdp.val("(() => { const el=document.querySelector('[data-privacy-status]'); return el ? el.getAttribute('data-privacy-status') : ''; })()") in ("active", "inactive")
              and ("Masking is on" in body or "Masking is off" in body
                   or "脱敏已启用" in body or "脱敏未启用" in body),
              body[:400])

        # 打开密钥开关并保存（真实点击 checkbox 与 Save）。
        cdp.val(js_click_selector('[data-privacy-toggle="secrets"]'))
        time.sleep(0.5)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(2)
        s, priv = req(base, "GET", "/api/v1/privacy/settings", key=admin_key)
        check("UI 保存后设置回读 secrets=true", s == 200 and priv.get("secrets") is True, priv)
        cdp.shot("09e-privacy-settings")

        # 预览：写入带密钥的文本，点 Preview，页面出现占位符。
        cdp.val(js_set_selector('textarea[placeholder="Paste a prompt, a config or a log line"]',
                                "preview sk-proj-abcdEFGH1234ijklMNOP5678qrst"))
        time.sleep(0.4)
        cdp.val(js_click_exact(["Preview", "预览"]))
        time.sleep(2)
        body = cdp.val("document.body.innerText") or ""
        check("预览显示占位符", "{{API_KEY_" in body, body[-500:])
        check("预览不回显原值", "sk-proj-abcdEFGH1234ijklMNOP5678qrst" not in body, body[-500:])
        cdp.shot("09f-privacy-preview")

        # 发一条带密钥的请求，让记录表有真实命中；回复应换回原值。
        s, chat = req(base, "POST", "/v1/chat/completions",
                      {"model": MODEL, "messages": [{"role": "user",
                       "content": "ui privacy sk-proj-abcdEFGH1234ijklMNOP5678qrst"}]},
                      key=client_key)
        restored = json.dumps(chat, ensure_ascii=False)
        check("开启脱敏后请求成功", s == 200, chat)
        check("回复中的占位符已换回原值", "sk-proj-abcdEFGH1234ijklMNOP5678qrst" in restored, restored[:500])

        cdp.nav(base + "/logs/masking", wait=6)
        body = cdp.val("document.body.innerText") or ""
        check("脱敏记录表出现 API_KEY 命中", "API_KEY" in body, body[-500:])
        cdp.val(js_click_exact(["Details", "详情"]))
        time.sleep(2)
        body = cdp.val("document.body.innerText") or ""
        check("脱敏详情打开并显示占位符",
              ("Masking details" in body or "脱敏详情" in body) and "{{API_KEY_" in body, body[-500:])
        cdp.shot("09g-privacy-record")

        # 关闭开关，避免影响后续动作。
        cdp.nav(base + "/logs/masking", wait=5)
        cdp.val(js_click_selector('[data-privacy-toggle="secrets"]'))
        time.sleep(0.4)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(2)
        s, priv = req(base, "GET", "/api/v1/privacy/settings", key=admin_key)
        check("关闭后 active=false", s == 200 and priv.get("active") is False, priv)

        # ---- 用户动作 7b：拖拽重排成员顺序（test-spec §4 行 4d，真实鼠标拖拽）----
        log("")
        log("=== 用户动作 7b：路由页拖拽重排成员并保存（真实鼠标拖拽）===")
        # 先把车道扩成 3 个成员：成员唯一键是 (渠道, 上游真名)，同一渠道的 3 个模型
        # 即可组成 3 成员车道，才能区分"拖到首位"与"拖到末位"。
        cdp.nav(base + "/routes", wait=4)
        cdp.val(js_click_exact(["Edit members", "编辑成员链"]))
        check("编排器打开", wait_for("!!document.querySelector('#lane-route-key')", 15))
        cdp.val(js_click_contains([CHANNEL]))
        time.sleep(0.6)
        for m in EXTRA_MODELS:
            cdp.val(js_click_aria(m))
            time.sleep(0.5)
        cdp.shot("11-composer-three-members")

        def member_rows():
            return cdp.val(js_member_row_rects()) or []

        def member_handles():
            return cdp.val(js_member_handle_rects()) or []

        # 候选模型名集合：用于在成员行文本里认出"这一行是哪个成员"。
        # 名称之间不互为前缀（见 EXTRA_MODELS 的命名约束），故顺序无关。
        CANDIDATES = [MODEL] + EXTRA_MODELS

        def draft_order():
            return cdp.val(js_member_row_models(CANDIDATES)) or []

        rows_before = member_rows()
        handles_before = member_handles()
        check("编排器里有 3 个成员行（拖拽前置条件）", len(rows_before) == 3, rows_before)
        check("每个成员行都有拖拽手柄（真实拖拽的按下点）",
              len(handles_before) == 3 and all(h for h in handles_before), handles_before)
        # 拖拽前先确认"按下点确实落在可拖拽元素上"：坐标算错或被遮挡时，
        # 浏览器不会发起 dragstart，页面侧表现为计数器全 0（实测踩过）。
        if handles_before:
            h0 = handles_before[0]
            hit = cdp.val(
                "(function(){var e=document.elementFromPoint(%s,%s);"
                "if(!e)return 'NONE';var d=e.closest('[draggable]');"
                "return (d?'draggable:':'NOT-draggable:')+e.tagName+'.'+(e.className||'').toString().slice(0,60);})()"
                % (h0["x"], h0["y"])
            )
            check("拖拽按下点落在可拖拽手柄上（未被遮挡）",
                  isinstance(hit, str) and hit.startswith("draggable:"), hit)
        if len(rows_before) == 3 and len(handles_before) == 3:
            # (a) 拖到末位：从第 1 行手柄按下，落到第 3 行下半（after）。
            dragged = cdp.drag(handles_before[0], rows_before[2], drop_after=True)
            check("拖拽事件链建立（dragIntercepted 后投递 drop）", dragged, cdp.last_drag_debug)
            time.sleep(0.6)
            cdp.shot("12-drag-to-last")
            order_mid = draft_order()
            check("拖到末位后草稿顺序变了（第 1 行移到末位）",
                  order_mid and order_mid[-1] == MODEL and order_mid[0] != MODEL,
                  order_mid)
            # (b) 拖回首位：从当前末行手柄按下，落到当前首行上半（before）。
            rows_mid = member_rows()
            handles_mid = member_handles()
            if len(rows_mid) == 3 and len(handles_mid) == 3:
                cdp.drag(handles_mid[2], rows_mid[0], drop_after=False)
                time.sleep(0.6)
            order_back = draft_order()
            check("拖回首位后草稿顺序复原", order_back and order_back[0] == MODEL, order_back)
            cdp.shot("13-drag-back-to-first")
            # 上移/下移按钮必须仍然存在且有效（拖拽不是唯一途径，test-spec §4 行 4d）。
            up_btns = cdp.val("[...document.querySelectorAll('button[aria-label]')]"
                              ".filter(function(b){return b.getAttribute('aria-label')==='Move up';}).length")
            check("上移/下移按钮仍然存在（拖拽不是唯一重排途径）", (up_btns or 0) == 3, up_btns)
            cdp.val(js_click_exact(["Save", "保存"]))
            time.sleep(3)
            s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
            got_order = [m.get("model") for m in (route.get("members") or [])]
            got_prio = [m.get("priority") for m in (route.get("members") or [])]
            check("保存后回读成员顺序与草稿一致（拖拽结果已固化）",
                  s == 200 and got_order and got_order[0] == MODEL, got_order)
            check("回读 priority 与新下标一一对应（降序，数字大者优先）",
                  got_prio == sorted(got_prio, reverse=True) and len(got_prio) == 3, got_prio)
        else:
            check("每个成员行都有拖拽手柄（真实拖拽的按下点）", False, "成员行数不足 3")
            check("拖到末位后草稿顺序变了（第 1 行移到末位）", False, "成员行数不足 3")
            check("拖回首位后草稿顺序复原", False, "成员行数不足 3")
            check("上移/下移按钮仍然存在（拖拽不是唯一重排途径）", False, "成员行数不足 3")
            check("保存后回读成员顺序与草稿一致（拖拽结果已固化）", False, "成员行数不足 3")
            check("回读 priority 与新下标一一对应（降序，数字大者优先）", False, "成员行数不足 3")

        # ---- 用户动作 7c：人工停用成员并验证端到端不再命中（test-spec §4 行 4e）----
        log("")
        log("=== 用户动作 7c：点击开关停用成员 → 保存 → 端到端不再命中 → 打开恢复 ===")
        s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        # 成员身份 = (渠道, 所选模型) → 用 model 定位行与断言成员；
        # upstream_model 是派生真名（转发目标）→ 用 X-Served-By 断言"命中了谁"（ADR 0008）。
        first_model = (route.get("members") or [{}])[0].get("model")
        first_upstream = (route.get("members") or [{}])[0].get("upstream_model")
        check("停用前该成员确实参与选路（X-Served-By 命中它）",
              first_upstream and (", model=%s" % first_upstream) in (http_served_by(base, MODEL, client_key) or ""),
              (first_upstream, http_served_by(base, MODEL, client_key)))
        cdp.nav(base + "/routes", wait=4)
        cdp.val(js_click_exact(["Edit members", "编辑成员链"]))
        check("编排器再次打开", wait_for("!!document.querySelector('#lane-route-key')", 15))
        time.sleep(0.8)
        toggled = cdp.val(js_click_member_switch_by_model(first_model))
        check("点中头名成员的开关（按成员行文本定位）", bool(toggled), first_model)
        time.sleep(0.6)
        cdp.shot("14-member-toggled-off")
        # 关闭态必须可见地降透明度 + 短标记（ui-spec §6.3：不得只靠开关本身）。
        composer_text = cdp.val("document.body.innerText") or ""
        check("关闭态出现「人工关闭」可见标记", "Manually disabled" in composer_text, composer_text[-300:])
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)
        s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        members_after = route.get("members") or []
        disabled_members = [m for m in members_after if m.get("enabled") is False]
        check("回读该成员 enabled=false 且仍在成员链里、位置不变",
              s == 200 and len(disabled_members) == 1
              and disabled_members[0].get("model") == first_model
              and members_after[0].get("model") == first_model,
              members_after)
        check("停用不改变成员数（开关不是删除别名）",
              len(members_after) == 3, [m.get("model") for m in members_after])
        # 端到端：头名成员被停用 → 不再命中它（X-Served-By 换人）。
        # X-Served-By 只在成功响应上（design-v1 §4.1），形态
        # `channel=<id>:<name>, model=<upstream>`；成员同属一个渠道，所以判据是
        # "命中的上游不再是它"，而不是渠道名。
        served_off = http_served_by(base, MODEL, client_key)
        check("停用后端到端仍成功（逃逸到次成员）", served_off is not None, served_off)
        check("停用后不再命中被关闭成员（X-Served-By 换人）",
              served_off is not None and (", model=%s" % first_upstream) not in served_off,
              served_off)
        # 重新打开 → 端到端必须恢复命中（test-spec §4 行 4e：必须实测恢复）。
        cdp.val(js_click_exact(["Edit members", "编辑成员链"]))
        wait_for("!!document.querySelector('#lane-route-key')", 15)
        time.sleep(0.8)
        cdp.val(js_click_member_switch_by_model(first_model))
        time.sleep(0.5)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)
        s, route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        check("重新打开后 enabled=true（读回写往返不丢）",
              s == 200 and all(m.get("enabled") is not False for m in (route.get("members") or [])),
              route.get("members"))
        served_on = http_served_by(base, MODEL, client_key)
        check("重新打开后端到端恢复命中被恢复的成员",
              served_on is not None and (", model=%s" % first_upstream) in served_on,
              served_on)
        # 卡片摘要与运行态：被停用成员标灰 + 「人工关闭」徽章（与 Cooldown/Circuit 可区分）。
        # 注意：上一步保存后弹窗会自动关闭，这里必须重新打开编辑器再切开关，
        # 否则点击落在已卸载的 DOM 上（实测：静默 no-op，卡片断言假失败）。
        cdp.val(js_click_exact(["Edit members", "编辑成员链"]))
        check("编排器第三次打开（卡片断言的前置）",
              wait_for("!!document.querySelector('#lane-route-key')", 15))
        time.sleep(0.8)
        cdp.val(js_click_member_switch_by_model(first_model))
        time.sleep(0.4)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)
        cdp.nav(base + "/routes", wait=5)
        card_body = cdp.val("document.body.innerText") or ""
        check("卡片摘要标出被人工停用的成员", "Manually disabled" in card_body, card_body[-300:])
        # 2026-12-02 用户裁决：卡片网格改列表，行首可拖动排序，并提供刷新/探活/清冷却。
        check("路由页以列表呈现车道",
              cdp.val("document.querySelectorAll('[data-lane-row]').length > 0"),
              card_body[-300:])
        check("车道行有拖动手柄",
              cdp.val("document.querySelector('[data-lane-row] [aria-label=\"Drag to reorder\"]') !== null"),
              card_body[-300:])
        # 2026-12-02：恢复动作统一到实时路由卡头，路由管理页不再放探活/清冷却按钮。
        check("路由管理页不再有探活/清冷却按钮",
              ("Probe now" not in card_body)
              and ("Clear cooldown and circuit" not in card_body),
              card_body[-300:])
        check("路由页页头有手动刷新",
              cdp.val("!![...document.querySelectorAll('button')].find(e=>['Refresh','刷新'].includes((e.textContent||'').trim()))"),
              card_body[:300])
        cdp.shot("15-card-disabled-member")
        # 复原（供后续日志/设置动作使用）。
        cdp.val(js_click_exact(["Edit members", "编辑成员链"]))
        wait_for("!!document.querySelector('#lane-route-key')", 15)
        time.sleep(0.8)
        cdp.val(js_click_member_switch_by_model(first_model))
        time.sleep(0.5)
        cdp.val(js_click_exact(["Save", "保存"]))
        time.sleep(3)

        # ---- 用户动作 7d：改渠道映射即时生效（ADR 0008 的核心修复）----
        log("")
        log("=== 用户动作 7d：渠道模型映射改动立即作用于已建车道 ===")
        # ADR 0008 之前：加入成员时把渠道映射"物化"写进成员字段，之后改映射对该成员
        # 完全失效。现在成员只存所选模型，真名由映射推导，所以**不重存车道**也应立即变化。
        s, before_route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        before_upstream = (before_route.get("members") or [{}])[0].get("upstream_model")
        # 给渠道加一条映射：所选模型 → 一个刻意不同的真名（fake 上游接受任意模型名）。
        s, ch_detail = req(base, "GET", "/api/v1/channels/" + CHANNEL, key=admin_key)
        original_mapping = ch_detail.get("model_mapping") or {}
        new_mapping = dict(original_mapping)
        new_mapping[first_model] = "ui-renamed/" + first_model
        put_body = {
            "type": ch_detail.get("type"),
            "base_url": ch_detail.get("base_url"),
            "models": ch_detail.get("models"),
            "enabled": True,
            "model_mapping": new_mapping,
        }
        # 渠道更新需要 key；用与建渠道时相同的 up_key（脚本内变量）。
        put_body["key"] = up_key
        s, _ = req(base, "PUT", "/api/v1/channels/" + CHANNEL, put_body, key=admin_key)
        check("渠道映射更新成功", s == 200, s)
        # **不重存车道**，直接回读：真名必须已跟随映射。
        s, after_route = req(base, "GET", "/api/v1/routes/" + MODEL, key=admin_key)
        after_upstream = (after_route.get("members") or [{}])[0].get("upstream_model")
        after_model = (after_route.get("members") or [{}])[0].get("model")
        check("成员存的仍是所选模型（未被真名污染）", after_model == first_model, after_model)
        check("改渠道映射后真名立即生效，无需重存车道",
              after_upstream == "ui-renamed/" + first_model and after_upstream != before_upstream,
              (before_upstream, after_upstream))
        # 端到端也应按新真名转发（X-Served-By 的 model= 段来自真名）。
        served_mapped = http_served_by(base, MODEL, client_key)
        check("端到端按新真名转发",
              served_mapped is not None and ("model=ui-renamed/" + first_model) in served_mapped,
              served_mapped)
        # 复原映射，避免影响后续动作。
        put_body["model_mapping"] = original_mapping
        req(base, "PUT", "/api/v1/channels/" + CHANNEL, put_body, key=admin_key)

        # ---- 用户动作 8：改系统设置并回读 ----
        log("")
        log("=== 用户动作 8：系统设置页保存并回读 ===")
        # 先验收侧边栏 IA：分组下拉、脱敏独立入口、设置在侧边栏内展开而不替换导航。
        cdp.nav(base + "/overview", wait=4)
        nav_body = cdp.val("document.body.innerText") or ""
        check("数据概览是一级入口且排在实时路由之后",
              all(x in nav_body for x in ("Live routing", "Overview"))
              or all(x in nav_body for x in ("实时路由", "数据概览")),
              nav_body[:400])
        sidebar_body = cdp.val("(() => { const n=document.querySelector('[data-slot=sidebar-inner]'); return n ? n.innerText : ''; })()") or ""
        check("渠道管理、使用日志与脱敏为侧边栏入口",
              (("Channels" in sidebar_body) or ("渠道管理" in sidebar_body))
              and ("Usage logs" in sidebar_body or "使用日志" in sidebar_body)
              and ("Masking" in sidebar_body or "脱敏" in sidebar_body),
              sidebar_body[:400])
        check("侧边栏不再有「渠道与模型」「用量」分组按钮",
              cdp.val("(() => { const labels=['Channels & models','渠道与模型','Usage','用量分析'];"
                      " const n=document.querySelector('[data-slot=sidebar-inner]');"
                      " if(!n) return false;"
                      " return ![...n.querySelectorAll('button,a')].some(e=>labels.includes((e.textContent||'').trim())); })()"),
              sidebar_body[:400])
        check("日志不再是独立分组入口",
              cdp.val("![...document.querySelectorAll('button')].some(b=>['Logs','日志'].includes((b.textContent||'').trim()))"),
              cdp.val("JSON.stringify([...document.querySelectorAll('button')].map(b=>(b.textContent||'').trim()).filter(Boolean).slice(0,20))"))
        before_path = cdp.val("location.pathname")
        opened = cdp.val(js_click_exact(["Settings", "系统设置"]))
        time.sleep(0.6)
        after_path = cdp.val("location.pathname")
        settings_body = cdp.val("document.body.innerText") or ""
        check("设置分组原地展开且不跳转",
              bool(opened) and after_path == before_path,
              (opened, before_path, after_path))
        check("设置分组展开四个设置域（模型目录为独立子项）",
              all(x in settings_body for x in
                  ("Site & Branding", "Models", "Model catalog", "Operations"))
              or all(x in settings_body for x in
                     ("站点与品牌", "模型", "模型目录", "运维")),
              settings_body[:500])
        settings_clicked = cdp.val(
            "(function(){var want=%s;var as=[...document.querySelectorAll('a')];"
            "for(var i=0;i<as.length;i++){var s=(as[i].textContent||'').trim();"
            "for(var j=0;j<want.length;j++){if(s===want[j]){as[i].click();return s;}}}"
            "return false;})()" % json.dumps(["Site & Branding", "站点与品牌"], ensure_ascii=False))
        time.sleep(2.5)
        settings_path = cdp.val("location.pathname") or ""
        settings_page_body = cdp.val("document.body.innerText") or ""
        check("设置子项进入真实路由", bool(settings_clicked) and settings_path.startswith("/system-settings"),
              (settings_clicked, settings_path))
        check("设置页主侧边栏保持常驻",
              ("Overview" in settings_page_body or "概览" in settings_page_body)
              and ("Settings" in settings_page_body or "系统设置" in settings_page_body),
              settings_page_body[:500])
        check("设置页内显示当前设置域的子分节",
              "System Information" in settings_page_body and "Header navigation" in settings_page_body
              or "系统信息" in settings_page_body and "顶部导航" in settings_page_body,
              settings_page_body[:500])
        cdp.shot("10-sidebar-groups")
        cdp.nav(base + "/system-settings/site/system-info", wait=4)
        check("进入系统设置页", cdp.val("location.pathname").startswith("/system-settings"), cdp.val("location.pathname"))
        # 站点名经 PUT /api/option/ 落库，回读走 GET /api/system/options/all（基座完整选项）。
        set_ok = cdp.val(js_set_by_name("SystemName", SITE_NAME))
        check("填入新的系统名称", bool(set_ok), set_ok)
        time.sleep(0.4)
        cdp.val(js_click_exact(["Save Changes", "Save changes", "保存更改"]))
        time.sleep(3)
        s, allopts = req(base, "GET", "/api/v1/system/options/all", key=admin_key)
        items = {i.get("key"): i.get("value") for i in (allopts.get("items") or [])} if isinstance(allopts, dict) else {}
        check("保存后回读 SystemName 一致", s == 200 and items.get("SystemName") == SITE_NAME, (s, items.get("SystemName")))
        cdp.shot("10-settings")

        # ---- 用户动作 9：渠道状态（渠道页行菜单「状态」抽屉 + 立即探活）----
        # test-spec §4 行 9 / ui-spec §6.4A / api-spec §6.12。
        # 2026-12-02 IA 收敛：/connections/health 汇总页已删除（302 → /live-routing），
        # 四块详情抽屉保留在渠道页行操作菜单「Status」。
        log("")
        log("=== 用户动作 9：渠道状态（渠道页行菜单 → 详情抽屉 → 立即探活）===")
        cdp.nav(base + "/connections/channels", wait=4)
        menu_rect = cdp.val(js_row_menu_rect(CHANNEL)) or {}
        has_menu = isinstance(menu_rect, dict) and ("x" in menu_rect)
        check("定位渠道行操作菜单", has_menu, menu_rect)
        if has_menu:
            cdp.click_at(menu_rect["x"], menu_rect["y"])
        time.sleep(1)
        status_item = cdp.val(js_menu_item_rect(["Status", "状态"])) or {}
        has_status = isinstance(status_item, dict) and ("x" in status_item)
        check("定位「状态」菜单项", has_status, status_item)
        if has_status:
            cdp.click_at(status_item["x"], status_item["y"])
        time.sleep(3)
        body = cdp.val("document.body.innerText") or ""
        check("抽屉出现（当前状态）", ("Channel status" in body) and ("Current status" in body), body[-400:])
        # 部分小标题由 CSS 转成大写（innerText 反映 text-transform），按大小写无关匹配。
        body_lower = body.lower()
        check("四块内容在（窗口概览 / 最近失败 / 探活历史 / 成员运行态）",
              all(k in body_lower for k in ("window overview", "recent failures", "probe history", "member runtime")),
              body[-400:])
        cdp.val(js_click_contains(["7d"]))
        time.sleep(2)
        body = cdp.val("document.body.innerText") or ""
        check("切换 7d 后窗口概览仍在", "Window overview" in body, body[-300:])
        s, before = req(base, "GET", "/api/v1/channels/" + CHANNEL + "/status", key=admin_key)
        before_n = len(before.get("probe_history") or []) if isinstance(before, dict) else -1
        cdp.val(js_click_contains(["Probe now", "立即探活"]))
        time.sleep(5)
        s, after = req(base, "GET", "/api/v1/channels/" + CHANNEL + "/status", key=admin_key)
        after_n = len(after.get("probe_history") or []) if isinstance(after, dict) else -1
        check("点「立即探活」后探活历史新增一条", after_n == before_n + 1, (before_n, after_n))
        cdp.shot("11-channel-status")

        log("")
        log("=== 结果：PASS=%d FAIL=%d ===" % (PASS["n"], FAIL["n"]))
        log("=== evidence: %s ===" % EVID)
        if FAIL["n"] == 0:
            log("PASS: L3 真实用户操作测试通过")
        else:
            log("FAIL: 存在未通过项")
        return 0 if FAIL["n"] == 0 else 1
    finally:
        if cdp:
            cdp.close()
        for p in reversed(procs):
            try:
                p.terminate()
            except Exception:
                pass
        for p in reversed(procs):
            try:
                p.wait(timeout=10)
            except Exception:
                try:
                    p.kill()
                except Exception:
                    pass
        run(["git", "checkout", "--", "web/dist/index.html"], cwd=REPO)
        logfh.close()


if __name__ == "__main__":
    # 每次运行用全新的工作目录（含全新 SQLite 与浏览器 profile），保证"未初始化"起点可复现。
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK, exist_ok=True)
    sys.exit(main())
