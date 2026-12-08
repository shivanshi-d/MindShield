import os, sys, tempfile
os.environ["SQLITE_PATH"] = os.path.join(tempfile.mkdtemp(), "t.db")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app as m

c = m.app.test_client()
ok = lambda cond, msg: print(("PASS " if cond else "FAIL ") + msg)

ok(c.get("/api/health").status_code == 200, "health")
ok(c.post("/api/pairings", json={"code": "ABCD2345"}).status_code == 201, "pair created")
ok(c.post("/api/pairings", json={"code": "ABCD2345"}).status_code == 409, "duplicate -> 409")
ok(c.post("/api/pairings", json={"code": "abc"}).status_code == 400, "bad code -> 400")
share = {"code": "ABCD2345", "category": "Sneaking", "period_start": "2026-12-02", "period_end": "2026-12-08"}
ok(c.post("/api/shares", json=share).status_code == 201, "share saved")
ok(c.post("/api/shares", json={**share, "url": "x"}).status_code == 400, "extra field rejected")
ok(c.post("/api/shares", json={**share, "category": "Unknown"}).status_code == 400, "bad category rejected")
ok(c.post("/api/shares", json={**share, "period_start": "2026-12-10"}).status_code == 400, "reversed dates rejected")
ok(c.post("/api/shares", json={**share, "code": "ZZZZ2345"}).status_code == 404, "unregistered code -> 404")
ok(c.get("/").status_code == 200, "parent home")
r = c.post("/view", data={"code": "abcd2345"})
ok(r.status_code == 200 and b"Sneaking" in r.data and b"Dec 2, 2026" in r.data, "parent sees share (lowercase input ok)")
ok(c.post("/view", data={"code": "WRONG234"}).status_code == 404, "wrong code -> 404")
for _ in range(10): c.post("/view", data={"code": "WRONG234"})
ok(c.post("/view", data={"code": "ABCD2345"}).status_code == 429, "guess limit -> 429")
m.FAILED.clear()
ok(c.post("/forget", data={"code": "ABCD2345"}).status_code == 200, "forget")
ok(c.post("/view", data={"code": "ABCD2345"}).status_code == 404, "code gone after forget")
ok(m.run("SELECT COUNT(*) FROM shares", fetch=True)[0][0] == 0, "shares deleted")
