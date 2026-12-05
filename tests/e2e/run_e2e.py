"""End-to-end tests: the REAL extension (production manifest) running in real Chromium.

https://claude.ai/** is intercepted and answered with tests/mock/mock-claude.html, so no real Claude account or usage
limit is involved. Content scripts, the service worker, alarms, storage and tab handling are all the real thing.

Setup:   pip install playwright && playwright install chromium
Run:     python3 tests/e2e/run_e2e.py            (all scenarios, ~5 minutes: several wait for real timers)
         python3 tests/e2e/run_e2e.py happy retry   (only scenarios whose name contains these words)
"""
import pathlib
import shutil
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

EXT = str(pathlib.Path(__file__).resolve().parents[2])
HTML = pathlib.Path(EXT, "tests/mock/mock-claude.html").read_bytes()
URL = "https://claude.ai/chat/mock-1234"
SHOTS = pathlib.Path("/tmp/car-shots")
SCENARIOS = []


def scenario(fn):
    SCENARIOS.append(fn)
    return fn


def wait_for(fn, timeout=20.0, step=0.25, msg=""):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception as e:  # service worker may be restarting
            last = e
        time.sleep(step)
    raise AssertionError(f"timed out after {timeout}s waiting for: {msg} (last={last!r})")


class Env:
    def __init__(self, pw, profile):
        self.pw = pw
        self.profile = profile
        self.ctx = None
        self.launch()

    def launch(self):
        self.ctx = self.pw.chromium.launch_persistent_context(
            self.profile,
            headless=True,
            channel="chromium",
            args=[f"--disable-extensions-except={EXT}", f"--load-extension={EXT}", "--headless=new"],
        )
        self.ctx.route("https://claude.ai/**", lambda r: r.fulfill(status=200, content_type="text/html", body=HTML))
        self.ctx.wait_for_event("serviceworker", timeout=15000) if not self.ctx.service_workers else None
        self.ext_id = self.sw.url.split("/")[2]

    @property
    def sw(self):
        return wait_for(lambda: self.ctx.service_workers[0] if self.ctx.service_workers else None, 15, msg="service worker")

    def restart(self):
        self.ctx.close()
        self.launch()

    def close(self):
        self.ctx.close()

    # -- extension state --
    def state(self):
        return self.sw.evaluate("CAR.storage.getState()")

    def settings(self):
        return self.sw.evaluate("CAR.storage.getSettings()")

    def log(self):
        return [e["e"] for e in self.sw.evaluate("CAR.storage.getLog()")]

    def configure(self, **settings):
        self.sw.evaluate("(p) => CAR.storage.setSettings(p)", settings)

    def reset(self, **settings):
        for p in list(self.ctx.pages):
            p.close()
        self.sw.evaluate("chrome.alarms.clearAll()")
        self.sw.evaluate("chrome.storage.local.clear()")
        self.sw.evaluate("dispatch({type: 'reset'})")
        self.configure(**settings)

    # -- mock page --
    def open(self, url=URL):
        page = self.ctx.new_page()
        page.goto(url)
        page.wait_for_function("window.__mock")
        page.wait_for_timeout(900)  # let the content script initialise
        return page

    @staticmethod
    def sent(page):
        return page.evaluate("__mock.sent")

    def phase(self):
        return self.state()["phase"]

    def last_reason(self):
        last = self.state().get("last")
        return last and last.get("reason")


# ------------------------------------------------------------------ scenarios


@scenario
def decoys_are_ignored(env):
    """Ordinary assistant prose and a quoted code block about limits must not start anything."""
    env.reset()
    page = env.open()
    page.wait_for_timeout(2500)
    st = env.state()
    assert st["phase"] == "idle" and not st["schedule"], st


@scenario
def happy_path_and_popup(env):
    """Detect -> countdown -> single resume -> verified response. Also screenshots the popup in each state."""
    SHOTS.mkdir(exist_ok=True)
    env.reset(safetyDelaySec=0, prompt="CONTINUE-1")
    page = env.open()
    page.evaluate("__mock.showLimit('in 8 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="phase waiting")
    sch = env.state()["schedule"]
    assert sch["key"] == "/chat/mock-1234" and sch["raw"] == "in 8 seconds", sch
    shot = env.ctx.new_page()
    shot.set_viewport_size({"width": 380, "height": 640})
    shot.goto(f"chrome-extension://{env.ext_id}/popup/popup.html")
    shot.wait_for_timeout(600)
    shot.screenshot(path=str(SHOTS / "popup-waiting.png"))
    title = shot.inner_text("#title")
    countdown = shot.inner_text("#countdown")
    assert title == "Waiting for reset" and countdown.count(":") == 2, (title, countdown)
    wait_for(lambda: len(env.sent(page)) == 1, 30, msg="prompt submitted")
    assert env.sent(page) == ["CONTINUE-1"]
    wait_for(lambda: env.phase() == "resumed", 20, msg="phase resumed")
    shot.wait_for_timeout(500)
    shot.screenshot(path=str(SHOTS / "popup-resumed.png"))
    assert shot.inner_text("#title") == "Successfully resumed"
    opts = env.ctx.new_page()
    opts.set_viewport_size({"width": 760, "height": 900})
    opts.goto(f"chrome-extension://{env.ext_id}/options/options.html")
    opts.wait_for_timeout(500)
    opts.screenshot(path=str(SHOTS / "options.png"), full_page=True)
    page.wait_for_timeout(6000)
    assert len(env.sent(page)) == 1, "prompt must be sent exactly once"
    log = env.log()
    assert any("waiting -> resuming" in l for l in log) and any("verifying -> resumed" in l for l in log), log


@scenario
def duplicate_detections_make_one_schedule(env):
    env.reset(safetyDelaySec=0)
    page = env.open()
    page.evaluate("__mock.showLimit('in 25 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    first = env.state()["schedule"]["id"]
    for _ in range(3):
        page.evaluate("__mock.showLimit('in 25 seconds')")
        page.wait_for_timeout(500)
    page.reload()
    page.wait_for_function("window.__mock")
    page.wait_for_timeout(2500)  # banner is re-detected after the refresh
    st = env.state()
    assert st["schedule"]["id"] == first, "a second schedule was created"
    fires = [a for a in env.sw.evaluate("chrome.alarms.getAll()") if a["name"] == "car-fire"]
    assert len(fires) == 1, fires
    env.sw.evaluate("dispatch({type: 'cancel', reason: 'user'})")
    assert env.phase() == "idle"


@scenario
def manual_message_cancels_schedule(env):
    env.reset(safetyDelaySec=0, prompt="AUTO-MUST-NOT-SEND")
    page = env.open()
    page.evaluate("__mock.showLimit('in 12 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    page.evaluate("__mock.clearLimit()")
    page.click("#composer")
    page.keyboard.type("my own message")
    page.keyboard.press("Enter")
    wait_for(lambda: env.phase() == "idle" and env.last_reason() == "manual-resume", 8, msg="cancelled by user message")
    page.wait_for_timeout(13000)
    assert env.sent(page) == ["my own message"], env.sent(page)


@scenario
def repeated_limits_follow_retry_rules(env):
    """Limit -> resume -> limit again -> resume -> limit again -> stop at the configured maximum (2)."""
    env.reset(safetyDelaySec=0, prompt="CONT", maxAttempts=2)
    page = env.open()
    page.evaluate("__mock.nextLimits = ['in 9 seconds', 'in 10 seconds', 'in 11 seconds']")
    page.evaluate("__mock.showLimit('in 8 seconds')")
    wait_for(lambda: env.phase() == "attention" and env.last_reason() == "max-attempts", 70, msg="max-attempts reached")
    assert env.sent(page) == ["CONT", "CONT"], env.sent(page)
    assert env.state()["chain"]["attemptsUsed"] == 2
    page.wait_for_timeout(4000)
    assert len(env.sent(page)) == 2, "no third automatic resume"


@scenario
def conversation_changed_sends_nothing(env):
    env.reset(safetyDelaySec=0, prompt="WRONG-CONVERSATION")
    page = env.open()
    page.evaluate("__mock.showLimit('in 10 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    page.click("#b-nav")
    wait_for(lambda: env.phase() == "attention", 25, msg="attention")
    assert env.last_reason() == "conversation-changed", env.state()
    assert env.sent(page) == []


@scenario
def tab_closed_asks_for_help(env):
    env.reset(safetyDelaySec=0, prompt="NO-TAB")
    page = env.open()
    page.evaluate("__mock.showLimit('in 10 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    page.close()
    wait_for(lambda: env.phase() == "attention", 25, msg="attention")
    assert env.last_reason() == "tab-closed", env.state()
    assert env.state()["schedule"], "schedule kept so Resume now still works"


@scenario
def survives_service_worker_termination(env):
    env.reset(safetyDelaySec=0, prompt="AFTER-SW-KILL")
    page = env.open()
    page.evaluate("__mock.showLimit('in 20 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    method = "cdp"
    try:
        cdp = env.ctx.new_cdp_session(page)
        cdp.send("ServiceWorker.enable")
        cdp.send("ServiceWorker.stopAllWorkers")
    except Exception:
        method = "runtime.reload"
        try:
            env.sw.evaluate("chrome.runtime.reload()")
        except Exception:
            pass
    print(f"    (worker stopped via {method})")
    wait_for(lambda: len(env.sent(page)) == 1, 45, msg="prompt submitted after worker restart")
    assert env.sent(page) == ["AFTER-SW-KILL"]
    page.wait_for_timeout(4000)
    assert len(env.sent(page)) == 1


@scenario
def survives_browser_restart(env):
    env.reset(safetyDelaySec=0, prompt="AFTER-RESTART")
    page = env.open()
    page.evaluate("__mock.showLimit('in 32 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    env.restart()
    assert env.phase() == "waiting", "schedule must be persisted"
    wait_for(  # re-created by the worker's startup reconcile
        lambda: "car-fire" in [a["name"] for a in env.sw.evaluate("chrome.alarms.getAll()")], 10, msg="car-fire alarm re-created"
    )
    page = env.open()
    wait_for(lambda: len(env.sent(page)) == 1, 45, msg="prompt submitted after restart")
    assert env.sent(page) == ["AFTER-RESTART"]


@scenario
def offline_then_online_retries(env):
    env.reset(safetyDelaySec=0, prompt="AFTER-OFFLINE")
    page = env.open()
    page.evaluate("__mock.showLimit('in 8 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    env.ctx.set_offline(True)
    wait_for(lambda: (env.state()["schedule"] or {}).get("transient", 0) >= 1, 25, msg="transient failure recorded")
    assert env.sent(page) == []
    env.ctx.set_offline(False)
    wait_for(lambda: len(env.sent(page)) == 1, 70, msg="retry after back-off")
    assert env.sent(page) == ["AFTER-OFFLINE"]


@scenario
def multiple_tabs_send_once_to_the_scheduled_conversation(env):
    env.reset(safetyDelaySec=0, prompt="MULTI")
    a = env.open(URL)
    b = env.open("https://claude.ai/chat/mock-5678")
    a.evaluate("__mock.showLimit('in 12 seconds')")
    b.evaluate("__mock.showLimit('in 12 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    key = env.state()["schedule"]["key"]
    wait_for(lambda: len(env.sent(a)) + len(env.sent(b)) >= 1, 40, msg="one send")
    a.wait_for_timeout(5000)
    assert len(env.sent(a)) + len(env.sent(b)) == 1, (env.sent(a), env.sent(b))
    target = a if key == "/chat/mock-1234" else b
    assert env.sent(target) == ["MULTI"], f"sent to the wrong conversation (scheduled {key})"


@scenario
def inline_notice_unreadable_notice_and_manual_schedule(env):
    env.reset(safetyDelaySec=0, prompt="MANUAL-FALLBACK")
    page = env.open()
    # 1) notice rendered inside the thread is still recognised
    page.evaluate("__mock.inline = true; __mock.showLimit('in 20 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="inline notice detected")
    env.sw.evaluate("dispatch({type: 'cancel', reason: 'user'})")
    # 2) notice with no reset time: found, but never auto-scheduled
    page.evaluate("__mock.inline = false; __mock.showLimit('')")
    wait_for(lambda: env.phase() == "attention" and env.last_reason() == "time-unreadable", 8, msg="unreadable notice")
    assert not env.state()["schedule"]
    # 3) manual schedule fallback
    page.evaluate("__mock.clearLimit()")
    tab_id = env.sw.evaluate("chrome.tabs.query({url: 'https://claude.ai/*'})")[0]["id"]
    res = env.sw.evaluate(
        "(id) => route({type: 'car:manual-schedule', tabId: id, text: 'in 6 seconds'}, {id: chrome.runtime.id})", tab_id
    )
    assert res["ok"], res
    wait_for(lambda: len(env.sent(page)) == 1, 30, msg="manual schedule sent")
    assert env.sent(page) == ["MANUAL-FALLBACK"]


@scenario
def disabling_during_countdown_cancels(env):
    env.reset(safetyDelaySec=0, prompt="DISABLED")
    page = env.open()
    page.evaluate("__mock.showLimit('in 15 seconds')")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    env.configure(enabled=False)
    wait_for(lambda: env.phase() == "idle" and env.last_reason() == "disabled", 5, msg="cancelled")
    page.wait_for_timeout(15000)
    assert env.sent(page) == []
    env.configure(enabled=True)


@scenario
def notice_still_blocking_after_reset_leaves_text_unsent(env):
    """If Claude never lets the message through, the prompt is typed once, never sent twice, and the user is told."""
    env.reset(safetyDelaySec=0, prompt="STALE-1")
    page = env.open()
    page.evaluate("__mock.showLimit('in 8 seconds', {noAutoClear: true})")
    wait_for(lambda: env.phase() == "waiting", 8, msg="waiting")
    wait_for(lambda: env.phase() == "attention", 40, msg="attention")
    assert env.last_reason() == "submit-failed", env.state()
    assert env.sent(page) == []
    assert "STALE-1" in page.inner_text("#composer")
    page.wait_for_timeout(5000)
    assert env.phase() == "attention", "no automatic second attempt"


@scenario
def no_response_after_submit_needs_attention(env):
    env.reset(safetyDelaySec=0, prompt="SILENT")
    page = env.open()
    page.evaluate("__mock.noResponse = true")
    page.evaluate("__mock.showLimit('in 8 seconds')")
    wait_for(lambda: env.phase() == "attention", 100, step=1, msg="no-response attention")
    assert env.last_reason() == "no-response", env.state()
    assert env.sent(page) == ["SILENT"], "must not re-send"


@scenario
def message_box_check_is_safe_and_accurate(env):
    """The popup's "Check message box" must prove the editor registers typed text, remove it, and never send."""
    env.reset()
    page = env.open()
    tab_id = env.sw.evaluate("chrome.tabs.query({url: 'https://claude.ai/*'})")[0]["id"]
    r = env.sw.evaluate("(id) => chrome.tabs.sendMessage(id, {type: 'car:self-test'})", tab_id)
    assert r["composerFound"] and r["sendButtonFound"], r
    assert r["inserted"] and r["sendReaction"] == "changed" and r["cleared"], r
    assert env.sent(page) == [] and page.inner_text("#composer") == ""


# ------------------------------------------------------------------ runner


def main():
    names = sys.argv[1:]
    chosen = [s for s in SCENARIOS if not names or any(n in s.__name__ for n in names)]
    profile = "/tmp/car-e2e-profile"
    shutil.rmtree(profile, ignore_errors=True)
    results = []
    with sync_playwright() as pw:
        env = Env(pw, profile)
        try:
            for fn in chosen:
                t = time.time()
                try:
                    fn(env)
                    results.append((fn.__name__, True, time.time() - t, ""))
                    print(f"PASS  {fn.__name__}  ({time.time() - t:.0f}s)", flush=True)
                except Exception as e:
                    results.append((fn.__name__, False, time.time() - t, str(e)))
                    print(f"FAIL  {fn.__name__}  ({time.time() - t:.0f}s)\n      {e}", flush=True)
                    if "--trace" in sys.argv:
                        traceback.print_exc()
        finally:
            env.close()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} scenarios passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
