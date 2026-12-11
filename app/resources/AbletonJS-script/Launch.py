# djwf: THE LAUNCH (docs/transport-cue.md 7h). Every exact transport verb is a stage then a quantized fire, timed here in Live's own
# pass, not by the app's clock: the app sends the line and the steps; each pass this checks Live's song time, stages every clip on the
# first pass at or past `stage_at`, fires them on the NEXT pass (a fire in the write pass sees the clip as it stood), and reports. A job
# that reaches `deadline` unstaged is refused (the app takes the next line), never fired late. The JS decides every step.
import time

from .Logging import logger

# djwf: a waiting job outlives its purpose past twice its way to the line plus this (the app gives up at the line + 2 s), never past
# EXPIRE_CAP_MS; or when the song time goes back more than BACK_MS past its receipt (an arrangement loop, a moved position).
EXPIRE_MARGIN_MS = 3000.0
EXPIRE_CAP_MS = 120000.0
BACK_MS = 150.0

class Launcher:
    def __init__(self, handlers, socket, song):
        self.handlers = handlers
        self.socket = socket
        self.song = song
        self.jobs = {}
        self.pass_n = 0
        self.seen_t = None
        self.seen_at = 0.0
        self.was_playing = False
        self.errors = set()

    # Live's main thread sees the song time move once per AUDIO BUFFER (43 ms steps at 2048, measured): run it on from the pass that
    # saw it change, so every decision here and every app read sees the song time now, not a buffer ago.
    def now_est(self):
        t = self.song.current_song_time
        now = time.perf_counter() * 1000
        playing = self.song.is_playing
        resumed = playing and not self.was_playing   # djwf: a resume at the same song time runs on from the resume, not from the stop
        self.was_playing = playing
        if t != self.seen_t or resumed:
            self.seen_t = t
            self.seen_at = now
            return t
        if not playing:
            return t
        return t + min(now - self.seen_at, 120.0) * self.song.tempo / 60000.0

    # djwf: nothing raises into Live's timer (one pass's failure must not stop the next); each distinct error is logged once
    def guard(self, fn, where):
        try:
            fn()
        except Exception as e:
            key = "%s: %s: %s" % (where, type(e).__name__, e)
            if key not in self.errors and len(self.errors) < 64:
                self.errors.add(key)
                logger.error("pass " + key)

    # djwf: jobs are keyed by (connection, id): another client's "L1" neither replaces nor cancels this one
    def add(self, connection, job):
        jid = str(job["id"])
        key = (connection, jid)
        if key in self.jobs and self.jobs[key]["state"] != "wait":
            raise Exception("job " + jid + " is already staged")
        now = time.perf_counter() * 1000
        got_t = self.now_est()
        tempo = self.song.tempo
        line = job.get("line")
        to_line = (line - got_t) * 60000.0 / tempo if line is not None and tempo > 0 else 0.0
        job = dict(job, conn=connection, state="wait", got=self.pass_n, got_t=got_t,
                   expire_at=now + min(EXPIRE_CAP_MS, 2 * max(0.0, to_line) + EXPIRE_MARGIN_MS),
                   back_t=got_t - BACK_MS * tempo / 60000.0)
        self.jobs[key] = job
        return {"accepted": True, "t": got_t, "pt": now}

    def cancel(self, jid, connection=None):
        key = (connection, str(jid))
        job = self.jobs.get(key)
        if not job:
            return {"cancelled": False, "state": "gone"}
        if job["state"] != "wait":
            return {"cancelled": False, "state": job["state"]}
        del self.jobs[key]
        return {"cancelled": True, "state": "wait"}

    def drop_connection(self, connection):
        for key in [k for k, j in self.jobs.items() if j["conn"] is connection]:
            del self.jobs[key]

    def _run(self, step):
        handler = self.handlers[step.get("ns", "clip")]
        r = handler.batch_js(handler.get_ns(step["id"]), step["steps"])
        if r.get("error"):
            raise Exception("stage %s step %s: %s" % (step["id"], r["error"]["step"], r["error"]["msg"]))

    def _reply(self, job, data):
        data["id"] = job["id"]
        data["line"] = job["line"]
        self.socket.send_to(job["conn"], "djwf_launch", data)

    def pump(self):
        self.pass_n += 1
        t = self.now_est()
        if not self.jobs:
            return
        for key in list(self.jobs.keys()):
            job = self.jobs.get(key)
            try:
                if job["state"] == "wait":
                    if self.pass_n <= job["got"]:
                        continue
                    if not self.song.is_playing:
                        del self.jobs[key]
                        self._reply(job, {"ok": False, "why": "stopped", "t": t})
                    elif t >= job["deadline"]:
                        del self.jobs[key]
                        self._reply(job, {"ok": False, "why": "late", "t": t})
                    elif t < job["back_t"] or time.perf_counter() * 1000 > job["expire_at"]:   # djwf
                        del self.jobs[key]
                        self._reply(job, {"ok": False, "why": "expired", "t": t})
                    elif t >= job["stage_at"]:
                        for step in job["stage"]:
                            self._run(step)
                        job["state"] = "staged"
                        job["staged"] = self.pass_n
                        job["stage_t"] = t
                elif job["state"] == "staged" and self.pass_n > job["staged"]:
                    del self.jobs[key]
                    for f in job["fire"]:
                        handler = self.handlers[f.get("ns", "clip_slot")]
                        handler.get_ns(f["id"]).fire()
                    self._reply(job, {"ok": True, "stage_t": job["stage_t"], "fire_t": t, "pt": time.perf_counter() * 1000})
            except Exception as e:
                self.jobs.pop(key, None)
                logger.error("launch %s: %s" % (job["id"], e))
                self._reply(job, {"ok": False, "why": "error", "msg": str(e), "state": job.get("state")})
