from __future__ import annotations

import asyncio
import csv
import hashlib
import hmac
import json
import math
import os
import random
import secrets
import sqlite3
import time
from contextlib import closing
from io import StringIO
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"
DB_PATH = DATA_DIR / "competition.sqlite3"
STATIC_DIR = Path(__file__).resolve().parent / "static"
APP_ENV = os.getenv("APP_ENV", "development").lower()
SESSION_SECONDS = 12 * 60 * 60
PLAYER_TEST_USERNAME = "player_test"
PHASE_NAMES = {
    1: "第一环节 · 外部小程序答题",
    2: "第二环节 · 分组抢答",
    3: "第三环节 · 风险选题",
    4: "第四环节 · 复活赛",
    5: "第五环节 · 情景答题",
}
GROUP_COUNTS = {1: 1, 2: 4, 3: 3, 4: 2, 5: 12}
ROLE_NAMES = {
    "developer": "开发者",
    "referee": "裁判",
    "player": "选手",
    "player_test": "选手测试账号",
    "judge": "评委",
    "projection": "投屏",
}
WEIGHTS = (0.4, 0.2, 0.2, 0.2)
BUZZ_LOCK = asyncio.Lock()
SOCKETS: set[WebSocket] = set()


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    return con


def password_hash(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 240_000)
    return salt.hex() + "$" + digest.hex()


def password_matches(password: str, encoded: str) -> bool:
    try:
        salt_hex, digest_hex = encoded.split("$", 1)
        digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), 240_000)
        return hmac.compare_digest(digest.hex(), digest_hex)
    except (ValueError, TypeError):
        return False


def is_supported_credential(value: str) -> bool:
    """Accept printable ASCII only: English letters, digits, and symbols."""
    return bool(value) and all("!" <= char <= "~" for char in value)


def init_db() -> None:
    with closing(connect()) as con:
        con.executescript(
            """
            CREATE TABLE IF NOT EXISTS teams(
                id INTEGER PRIMARY KEY, team_no INTEGER NOT NULL UNIQUE, name TEXT NOT NULL,
                stage1_points REAL, stage2_points REAL, final_total REAL
            );
            CREATE TABLE IF NOT EXISTS players(
                id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id),
                member_no INTEGER NOT NULL, name TEXT NOT NULL, UNIQUE(team_id,member_no)
            );
            CREATE TABLE IF NOT EXISTS users(
                id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
                role TEXT NOT NULL, team_id INTEGER REFERENCES teams(id),
                player_id INTEGER REFERENCES players(id), enabled INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS sessions(
                token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
                expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
                selected_player_id INTEGER REFERENCES players(id)
            );
            CREATE TABLE IF NOT EXISTS event_state(
                id INTEGER PRIMARY KEY CHECK(id=1), current_phase INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'not_started', group_no INTEGER NOT NULL DEFAULT 1,
                group_count INTEGER NOT NULL DEFAULT 1, attempt_no INTEGER NOT NULL DEFAULT 1,
                countdown_end_ms INTEGER, buzz_winner_team_id INTEGER, buzz_winner_player_id INTEGER,
                current_question_no INTEGER NOT NULL DEFAULT 1,
                qualified_direct_json TEXT NOT NULL DEFAULT '[]',
                qualified_revival_json TEXT NOT NULL DEFAULT '[]'
            );
            CREATE TABLE IF NOT EXISTS phase_participants(
                phase INTEGER NOT NULL, team_id INTEGER NOT NULL REFERENCES teams(id),
                group_no INTEGER NOT NULL, order_no INTEGER NOT NULL, PRIMARY KEY(phase,team_id)
            );
            CREATE TABLE IF NOT EXISTS projection_focus(
                id INTEGER PRIMARY KEY CHECK(id=1), phase INTEGER NOT NULL,
                group_no INTEGER NOT NULL, attempt_no INTEGER NOT NULL,
                team_id INTEGER NOT NULL REFERENCES teams(id), updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS elimination_announcements(
                phase INTEGER PRIMARY KEY CHECK(phase BETWEEN 1 AND 4),
                announced_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS score_entries(
                id INTEGER PRIMARY KEY, phase INTEGER NOT NULL, team_id INTEGER NOT NULL REFERENCES teams(id),
                player_id INTEGER REFERENCES players(id), group_no INTEGER NOT NULL DEFAULT 1,
                attempt_no INTEGER NOT NULL DEFAULT 1, value REAL NOT NULL, kind TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '', valid INTEGER NOT NULL DEFAULT 1,
                created_by INTEGER REFERENCES users(id), created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS judge_scores(
                id INTEGER PRIMARY KEY, phase INTEGER NOT NULL DEFAULT 5,
                team_id INTEGER NOT NULL REFERENCES teams(id), judge_user_id INTEGER NOT NULL REFERENCES users(id),
                attempt_no INTEGER NOT NULL DEFAULT 1, professional REAL NOT NULL, standard REAL NOT NULL,
                communication REAL NOT NULL, stage_presence REAL NOT NULL, weighted REAL NOT NULL,
                confirmed INTEGER NOT NULL DEFAULT 0, valid INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL,
                UNIQUE(team_id,judge_user_id,attempt_no)
            );
            CREATE TABLE IF NOT EXISTS judge_scoring_windows(
                team_id INTEGER NOT NULL REFERENCES teams(id),
                attempt_no INTEGER NOT NULL,
                PRIMARY KEY(team_id,attempt_no)
            );
            CREATE TABLE IF NOT EXISTS questions(
                id INTEGER PRIMARY KEY, phase INTEGER NOT NULL, prompt TEXT NOT NULL,
                answer TEXT NOT NULL DEFAULT '', options TEXT NOT NULL DEFAULT '[]',
                tier INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS question_assignments(
                id INTEGER PRIMARY KEY, phase INTEGER NOT NULL, group_no INTEGER NOT NULL,
                attempt_no INTEGER NOT NULL, team_id INTEGER NOT NULL REFERENCES teams(id),
                slot_no INTEGER NOT NULL, question_id INTEGER NOT NULL REFERENCES questions(id),
                valid INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS operation_log(
                id INTEGER PRIMARY KEY, actor_id INTEGER REFERENCES users(id), action TEXT NOT NULL,
                details TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS replay_backups(
                id INTEGER PRIMARY KEY, batch_id TEXT NOT NULL, scope TEXT NOT NULL,
                phase INTEGER NOT NULL, group_no INTEGER NOT NULL, team_id INTEGER REFERENCES teams(id),
                from_attempt INTEGER NOT NULL, to_attempt INTEGER NOT NULL,
                prior_status TEXT NOT NULL, prior_group_no INTEGER NOT NULL,
                prior_attempt_no INTEGER NOT NULL, prior_current_question_no INTEGER NOT NULL,
                prior_countdown_end_ms INTEGER,
                prior_buzz_winner_team_id INTEGER, prior_buzz_winner_player_id INTEGER,
                actor_id INTEGER REFERENCES users(id), created_at INTEGER NOT NULL,
                completed_at INTEGER, restored_at INTEGER
            );
            """
        )
        question_columns = {row["name"] for row in con.execute("PRAGMA table_info(questions)")}
        if "options" not in question_columns:
            con.execute("ALTER TABLE questions ADD COLUMN options TEXT NOT NULL DEFAULT '[]'")
        replay_columns = {row["name"] for row in con.execute("PRAGMA table_info(replay_backups)")}
        if "team_id" not in replay_columns:
            con.execute("ALTER TABLE replay_backups ADD COLUMN team_id INTEGER REFERENCES teams(id)")
        session_columns = {row["name"] for row in con.execute("PRAGMA table_info(sessions)")}
        if "selected_player_id" not in session_columns:
            con.execute("ALTER TABLE sessions ADD COLUMN selected_player_id INTEGER REFERENCES players(id)")
        con.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS unique_player_login ON users(player_id) WHERE role='player' AND player_id IS NOT NULL"
        )
        if con.execute("SELECT COUNT(*) FROM event_state").fetchone()[0] == 0:
            con.execute("INSERT INTO event_state(id) VALUES(1)")
        if APP_ENV != "production" and con.execute("SELECT COUNT(*) FROM teams").fetchone()[0] == 0:
            for number in range(1, 39):
                con.execute("INSERT INTO teams(team_no,name) VALUES(?,?)", (number, f"队伍{number:02d}"))
                team_id = con.execute("SELECT id FROM teams WHERE team_no=?", (number,)).fetchone()["id"]
                for member_no in range(1, 4):
                    con.execute(
                        "INSERT INTO players(team_id,member_no,name) VALUES(?,?,?)",
                        (team_id, member_no, f"选手{member_no}"),
                    )
            players = con.execute("SELECT id,team_id FROM players ORDER BY id").fetchall()
            demo_users: list[tuple[str, str, int | None, int | None]] = [
                ("admin", "developer", None, None),
                ("referee", "referee", None, None),
                ("screen", "projection", None, None),
            ]
            demo_users.extend((f"judge{i:02d}", "judge", None, None) for i in range(1, 31))
            demo_users.extend(
                (f"player{i:03d}", "player", row["team_id"], row["id"])
                for i, row in enumerate(players, 1)
            )
            for username, role, team_id, player_id in demo_users:
                con.execute(
                    "INSERT INTO users(username,password_hash,role,team_id,player_id) VALUES(?,?,?,?,?)",
                    (username, password_hash("demo123!"), role, team_id, player_id),
                )
            team_ids = [r["id"] for r in con.execute("SELECT id FROM teams ORDER BY team_no")]
            con.executemany(
                "INSERT INTO phase_participants(phase,team_id,group_no,order_no) VALUES(1,?,1,?)",
                [(team_id, i) for i, team_id in enumerate(team_ids, 1)],
            )
        test_user = con.execute(
            "SELECT id,username FROM users WHERE role='player_test' ORDER BY id LIMIT 1"
        ).fetchone()
        test_username_conflict = con.execute(
            "SELECT id FROM users WHERE username=?", (PLAYER_TEST_USERNAME,)
        ).fetchone()
        if test_user:
            if test_user["username"] != PLAYER_TEST_USERNAME:
                if test_username_conflict and test_username_conflict["id"] != test_user["id"]:
                    raise RuntimeError("player_test 账号名已被其他角色占用，无法迁移测试账号")
                con.execute(
                    "UPDATE users SET username=? WHERE id=?",
                    (PLAYER_TEST_USERNAME, test_user["id"]),
                )
        elif APP_ENV != "production":
            if test_username_conflict:
                raise RuntimeError("player_test 账号名已被其他角色占用，无法创建测试账号")
            con.execute(
                "INSERT INTO users(username,password_hash,role) VALUES(?,?,?)",
                (PLAYER_TEST_USERNAME, password_hash("demo123!"), "player_test"),
            )
        if APP_ENV != "production" and con.execute(
            "SELECT COUNT(*) FROM questions WHERE phase=0"
        ).fetchone()[0] == 0:
            question_bank = json.loads((DATA_DIR / "question-bank-arithmetic-10.json").read_text(encoding="utf-8"))
            con.executemany(
                """INSERT INTO questions(phase,prompt,answer,options,tier,created_at)
                   VALUES(0,?,?,?,?,?)""",
                [
                    (question["prompt"], question["answer"], json.dumps(question["options"], ensure_ascii=False),
                     question["tier"], int(time.time()))
                    for question in question_bank
                ],
            )
        if APP_ENV == "production" and os.getenv("BOOTSTRAP_ADMIN_PASSWORD"):
            if con.execute("SELECT COUNT(*) FROM users WHERE role='developer'").fetchone()[0] == 0:
                bootstrap_password = os.environ["BOOTSTRAP_ADMIN_PASSWORD"]
                if not is_supported_credential(bootstrap_password):
                    raise RuntimeError("BOOTSTRAP_ADMIN_PASSWORD 只能使用英文、数字和符号")
                con.execute(
                    "INSERT INTO users(username,password_hash,role) VALUES(?,?,?)",
                    ("admin", password_hash(bootstrap_password), "developer"),
                )
        con.commit()


init_db()
app = FastAPI(title="西南大区赛竞赛系统")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/config")
def public_config() -> dict[str, str | bool]:
    return {"app": "southwest-competition", "demo_accounts": APP_ENV != "production"}


def user_from_header(authorization: str | None) -> dict[str, Any]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "请先登录")
    token_hash = hashlib.sha256(authorization[7:].strip().encode()).hexdigest()
    with closing(connect()) as con:
        row = con.execute(
            """SELECT u.id,u.username,u.role,
                      CASE WHEN u.role='player_test' THEN p.id ELSE u.player_id END AS player_id,
                      CASE WHEN u.role='player_test' THEN p.team_id ELSE u.team_id END AS team_id,
                      s.selected_player_id,
                      p.member_no AS selected_member_no,p.name AS selected_player_name,
                      pu.username AS selected_player_username,pu.enabled AS selected_player_enabled,
                      t.team_no AS selected_team_no,t.name AS selected_team_name
               FROM sessions s
               JOIN users u ON u.id=s.user_id
               LEFT JOIN players p ON p.id=s.selected_player_id
               LEFT JOIN users pu ON pu.player_id=p.id AND pu.role='player'
               LEFT JOIN teams t ON t.id=p.team_id
               WHERE s.token_hash=? AND s.expires_at>? AND u.enabled=1""",
            (token_hash, int(time.time())),
        ).fetchone()
    if not row:
        raise HTTPException(401, "登录已失效，请重新登录")
    return dict(row)


def require_role(user: dict[str, Any], *roles: str) -> None:
    if user["role"] not in roles:
        raise HTTPException(403, "当前账号没有此操作权限")


def player_context(user: dict[str, Any]) -> dict[str, Any]:
    if user["role"] == "player_test":
        if not user.get("player_id") or not user.get("team_id"):
            raise HTTPException(409, "请先在页面顶部选择测试选手")
        if user.get("selected_player_enabled") == 0:
            raise HTTPException(409, "当前选手账号已停用，请切换其他测试选手")
        return {**user, "role": "player"}
    require_role(user, "player")
    return user


def log_action(con: sqlite3.Connection, user_id: int, action: str, details: str = "") -> None:
    con.execute(
        "INSERT INTO operation_log(actor_id,action,details,created_at) VALUES(?,?,?,?)",
        (user_id, action, details[:500], int(time.time())),
    )


def read_state(con: sqlite3.Connection) -> dict[str, Any]:
    return dict(con.execute("SELECT * FROM event_state WHERE id=1").fetchone())


def phase_team_ids(con: sqlite3.Connection, phase: int) -> list[int]:
    if phase == 1:
        return [r["id"] for r in con.execute("SELECT id FROM teams ORDER BY team_no")]
    return [r["team_id"] for r in con.execute(
        "SELECT team_id FROM phase_participants WHERE phase=? ORDER BY group_no,order_no", (phase,)
    )]


def phase_elimination_sets(con: sqlite3.Connection, phase: int) -> tuple[set[int], set[int]]:
    state = read_state(con)
    direct_ids = {int(team_id) for team_id in json.loads(state["qualified_direct_json"])}
    current_ids = set(phase_team_ids(con, phase))
    if phase == 3:
        promoted_ids = direct_ids
    elif phase == 4:
        promoted_ids = set(phase_team_ids(con, 5)) & current_ids
    else:
        promoted_ids = set(phase_team_ids(con, phase + 1))
    return current_ids, promoted_ids


def score_snapshot(con: sqlite3.Connection) -> list[dict[str, Any]]:
    teams = con.execute("SELECT * FROM teams ORDER BY team_no").fetchall()
    players_by_team: dict[int, list[dict[str, Any]]] = {}
    player_rows = con.execute(
        "SELECT id,team_id,member_no,name FROM players ORDER BY team_id,member_no"
    ).fetchall()
    for row in player_rows:
        players_by_team.setdefault(row["team_id"], []).append(dict(row))
    individual_scores = {
        row["player_id"]: float(row["value"])
        for row in con.execute(
            """SELECT player_id,value FROM score_entries WHERE phase=1 AND kind='individual' AND valid=1"""
        )
    }
    phase1_adjustments = {
        row["team_id"]: float(row["value"])
        for row in con.execute(
            """SELECT team_id,SUM(value) AS value FROM score_entries
               WHERE phase=1 AND kind='adjustment' AND valid=1 GROUP BY team_id"""
        )
    }
    phase_points = {
        (row["phase"], row["team_id"]): float(row["value"])
        for row in con.execute(
            """SELECT phase,team_id,SUM(value) AS value FROM score_entries
               WHERE phase IN (2,3,4) AND kind!='override' AND valid=1 GROUP BY phase,team_id"""
        )
    }
    phase_overrides: dict[tuple[int, int], sqlite3.Row] = {}
    for row in con.execute(
        """SELECT id,phase,team_id,value FROM score_entries
           WHERE phase IN (2,3,4) AND kind='override' AND valid=1 ORDER BY id"""
    ):
        phase_overrides[(row["phase"], row["team_id"])] = row
    for key, override in phase_overrides.items():
        later_points = con.execute(
            """SELECT COALESCE(SUM(value),0) FROM score_entries
               WHERE phase=? AND team_id=? AND id>? AND kind!='override' AND valid=1""",
            (override["phase"], override["team_id"], override["id"]),
        ).fetchone()[0]
        phase_points[key] = float(override["value"]) + float(later_points)
    judge_scores: dict[int, list[float]] = {}
    for row in con.execute(
        """SELECT team_id,weighted FROM judge_scores WHERE phase=5 AND valid=1 AND confirmed=1
           ORDER BY team_id,weighted"""
    ):
        judge_scores.setdefault(row["team_id"], []).append(float(row["weighted"]))
    phase5_adjustments = {
        row["team_id"]: float(row["value"])
        for row in con.execute(
            """SELECT team_id,SUM(value) AS value FROM score_entries
               WHERE phase=5 AND kind='adjustment' AND valid=1 GROUP BY team_id"""
        )
    }
    phase5_overrides = {
        row["team_id"]: row
        for row in con.execute(
            """SELECT s.id,s.team_id,s.value FROM score_entries s
               WHERE s.phase=5 AND s.kind='override' AND s.valid=1
               AND s.id=(SELECT MAX(x.id) FROM score_entries x
                         WHERE x.phase=5 AND x.team_id=s.team_id AND x.kind='override' AND x.valid=1)"""
        )
    }
    result: list[dict[str, Any]] = []
    for team in teams:
        team_id = team["id"]
        players = players_by_team.get(team_id, [])
        scored_members = [individual_scores[p["id"]] for p in players if p["id"] in individual_scores]
        phase1 = sum(scored_members) / 3 if len(players) == 3 and len(scored_members) == 3 else None
        if phase1 is not None:
            phase1 += phase1_adjustments.get(team_id, 0.0)
        points = {phase: phase_points.get((phase, team_id), 0.0) for phase in (2, 3, 4)}
        prelim = (phase1 or 0.0) + points[2] + points[3]
        judge_values = judge_scores.get(team_id, [])
        judge_average = round(sum(judge_values[6:-6]) / 18, 2) if len(judge_values) == 30 else None
        judge_override = phase5_overrides.get(team_id)
        if judge_override is not None:
            later_adjustments = con.execute(
                """SELECT COALESCE(SUM(value),0) FROM score_entries
                   WHERE phase=5 AND team_id=? AND id>? AND kind='adjustment' AND valid=1""",
                (team_id, judge_override["id"]),
            ).fetchone()[0]
            judge_average = round(float(judge_override["value"]) + float(later_adjustments), 2)
        elif judge_average is not None:
            judge_average = round(judge_average + phase5_adjustments.get(team_id, 0.0), 2)
        result.append({
            "id": team_id, "team_no": team["team_no"], "name": team["name"],
            "players": [{"id": p["id"], "member_no": p["member_no"], "name": p["name"]} for p in players],
            "phase1": round(phase1, 2) if phase1 is not None else None, "phase2": round(points[2], 2),
            "phase3": round(points[3], 2), "phase4": round(points[4], 2),
            "prelim_total": round(prelim, 2), "judge_average": judge_average,
            "stage1_points": team["stage1_points"], "stage2_points": team["stage2_points"],
            "final_total": team["final_total"],
        })
    return result


def current_attempt(con: sqlite3.Connection, phase: int, group_no: int) -> int:
    attempts = []
    latest_replay = con.execute(
        "SELECT MAX(to_attempt) FROM replay_backups WHERE phase=? AND group_no=?",
        (phase, group_no),
    ).fetchone()[0]
    if latest_replay is not None:
        attempts.append(int(latest_replay))
    for table in ("question_assignments", "score_entries"):
        row = con.execute(
            f"SELECT MAX(attempt_no) AS value FROM {table} WHERE phase=? AND group_no=?",
            (phase, group_no),
        ).fetchone()
        if row and row["value"] is not None:
            attempts.append(int(row["value"]))
    if phase == 5:
        team = con.execute(
            "SELECT team_id FROM phase_participants WHERE phase=5 AND group_no=?", (group_no,)
        ).fetchone()
        if team:
            row = con.execute(
                "SELECT MAX(attempt_no) AS value FROM judge_scores WHERE phase=5 AND team_id=?",
                (team["team_id"],),
            ).fetchone()
            if row and row["value"] is not None:
                attempts.append(int(row["value"]))
    return max(attempts, default=1)


def active_attempt(con: sqlite3.Connection, phase: int, group_no: int) -> int:
    attempts = []
    for table in ("question_assignments", "score_entries"):
        row = con.execute(
            f"SELECT MAX(attempt_no) AS value FROM {table} WHERE phase=? AND group_no=? AND valid=1",
            (phase, group_no),
        ).fetchone()
        if row and row["value"] is not None:
            attempts.append(int(row["value"]))
    if phase == 5:
        row = con.execute(
            """SELECT MAX(j.attempt_no) AS value FROM judge_scores j JOIN phase_participants p ON p.team_id=j.team_id
               WHERE p.phase=5 AND p.group_no=? AND j.phase=5 AND j.valid=1""",
            (group_no,),
        ).fetchone()
        if row and row["value"] is not None:
            attempts.append(int(row["value"]))
    return max(attempts, default=1)


def active_team_attempt(
    con: sqlite3.Connection, phase: int, group_no: int, team_id: int, fallback: int = 1
) -> int:
    attempts = []
    for table in ("question_assignments", "score_entries"):
        row = con.execute(
            f"SELECT MAX(attempt_no) AS value FROM {table} WHERE phase=? AND group_no=? AND team_id=? AND valid=1",
            (phase, group_no, team_id),
        ).fetchone()
        if row and row["value"] is not None:
            attempts.append(int(row["value"]))
    if phase == 5:
        row = con.execute(
            "SELECT MAX(attempt_no) AS value FROM judge_scores WHERE phase=5 AND team_id=? AND valid=1",
            (team_id,),
        ).fetchone()
        if row and row["value"] is not None:
            attempts.append(int(row["value"]))
    return max(attempts, default=fallback)


def active_replay_for_group(con: sqlite3.Connection, phase: int, group_no: int) -> sqlite3.Row | None:
    return con.execute(
        """SELECT * FROM replay_backups WHERE phase=? AND group_no=?
           AND completed_at IS NULL AND restored_at IS NULL ORDER BY id DESC LIMIT 1""",
        (phase, group_no),
    ).fetchone()


def completed_team_replays_for_group(con: sqlite3.Connection, phase: int, group_no: int) -> set[int]:
    return {
        int(row["team_id"])
        for row in con.execute(
            """SELECT DISTINCT team_id FROM replay_backups WHERE phase=? AND group_no=? AND scope='team'
               AND prior_status='running' AND prior_group_no=? AND completed_at IS NOT NULL
               AND restored_at IS NULL AND team_id IS NOT NULL""",
            (phase, group_no, group_no),
        )
    }


def group_team_ids(con: sqlite3.Connection, phase: int, group_no: int) -> list[int]:
    if phase == 1:
        return phase_team_ids(con, 1)
    return [r["team_id"] for r in con.execute(
        "SELECT team_id FROM phase_participants WHERE phase=? AND group_no=? ORDER BY order_no",
        (phase, group_no),
    )]


def question_count(phase: int, team_count: int) -> int:
    return {2: 10, 3: team_count, 4: 12}.get(phase, 0)


def draw_questions(
    con: sqlite3.Connection, phase: int, group_no: int, attempt: int, team_ids: list[int]
) -> list[int]:
    if phase not in (2, 3, 4) or not team_ids:
        return []
    if phase == 3:
        raise HTTPException(400, "第三环节由队伍先选10、20或30分档，再抽取对应题目")
    needed = question_count(phase, len(team_ids))
    marks = ",".join("?" for _ in team_ids)
    used = {
        r["question_id"] for r in con.execute(
            f"SELECT DISTINCT question_id FROM question_assignments WHERE team_id IN ({marks})",
            team_ids,
        )
    }
    candidates = con.execute(
        "SELECT id FROM questions WHERE phase IN (?,0) AND enabled=1 ORDER BY RANDOM()", (phase,)
    ).fetchall()
    selected = [r["id"] for r in candidates if r["id"] not in used][:needed]
    if len(selected) < needed:
        raise HTTPException(409, f"本组可用新题不足，需要{needed}道，目前只有{len(selected)}道")
    if phase == 3:
        for team_id, question_id in zip(team_ids, selected):
            con.execute(
                """INSERT INTO question_assignments(phase,group_no,attempt_no,team_id,slot_no,question_id)
                   VALUES(?,?,?,?,1,?)""",
                (phase, group_no, attempt, team_id, question_id),
            )
    else:
        for team_id in team_ids:
            for slot_no, question_id in enumerate(selected, 1):
                con.execute(
                    """INSERT INTO question_assignments(phase,group_no,attempt_no,team_id,slot_no,question_id)
                       VALUES(?,?,?,?,?,?)""",
                    (phase, group_no, attempt, team_id, slot_no, question_id),
                )
    return selected


def dashboard_payload(user: dict[str, Any]) -> dict[str, Any]:
    with closing(connect()) as con:
        state = read_state(con)
        all_teams = score_snapshot(con)
        visible_ids = set(phase_team_ids(con, state["current_phase"]))
        direct_ids = set(json.loads(state["qualified_direct_json"]))
        revival_ids = set(json.loads(state["qualified_revival_json"]))
        if state["current_phase"] == 3 and state["status"] == "settled":
            visible_ids = set(phase_team_ids(con, 3))
        if state["current_phase"] == 4:
            visible_ids = set(phase_team_ids(con, 4))
        elimination_announced = False
        eliminated_ids: set[int] = set()
        current_phase = int(state["current_phase"])
        if current_phase in (1, 2, 3, 4):
            elimination_announced = con.execute(
                "SELECT 1 FROM elimination_announcements WHERE phase=?", (current_phase,)
            ).fetchone() is not None
            if elimination_announced and state["status"] == "settled":
                current_ids, promoted_ids = phase_elimination_sets(con, current_phase)
                eliminated_ids = current_ids - promoted_ids
        final_settled = state["current_phase"] == 5 and state["status"] == "settled"
        final_ranks = {}
        if final_settled:
            finalists = sorted(
                (team for team in all_teams if team["id"] in visible_ids and team["final_total"] is not None),
                key=lambda team: (-team["final_total"], team["team_no"]),
            )
            final_ranks = {team["id"]: rank for rank, team in enumerate(finalists, 1)}
        if user["role"] in ("player", "player_test"):
            visible_ids = {user["team_id"]} if user.get("team_id") else set()
        elif user["role"] == "judge" and state["current_phase"] != 5:
            visible_ids = {team["id"] for team in all_teams}
        teams = [t for t in all_teams if t["id"] in visible_ids]
        for team in teams:
            team["final_rank"] = final_ranks.get(team["id"])
            team["eliminated"] = team["id"] in eliminated_ids
            team["qualification_status"] = (
                "晋级" if team["final_rank"] is not None and team["final_rank"] <= 8
                else "直通第五环节" if team["id"] in direct_ids and state["current_phase"] in (3, 4)
                else "参加复活赛" if team["id"] in revival_ids and state["current_phase"] in (3, 4)
                else ""
            )
            if state["current_phase"] == 5 and not final_settled:
                team["stage2_points"] = None
                team["final_total"] = None
        score_key = "prelim_total" if state["current_phase"] <= 3 else (
            "phase4" if state["current_phase"] == 4 else "final_total" if final_settled else "judge_average"
        )
        teams.sort(key=lambda t: (t[score_key] is None, -(t[score_key] or 0), t["team_no"]))
        phase_counts = {
            int(r["phase"]): int(r["n"]) for r in con.execute(
                "SELECT phase,COUNT(*) AS n FROM phase_participants GROUP BY phase"
            )
        }
        phase_team_groups = {
            int(row["team_id"]): int(row["group_no"])
            for row in con.execute(
                "SELECT team_id,group_no FROM phase_participants WHERE phase=?",
                (state["current_phase"],),
            )
        }
        draw_phase = state["current_phase"] + 1 if state["status"] == "settled" and state["current_phase"] in (1, 2) else None
        if state["current_phase"] == 2 and state["status"] == "not_started":
            draw_phase = 2
        phase_draw = None
        if draw_phase:
            draw_rows = con.execute(
                """SELECT p.group_no,p.order_no,t.id AS team_id,t.team_no,t.name
                   FROM phase_participants p JOIN teams t ON t.id=p.team_id
                   WHERE p.phase=? ORDER BY p.group_no,p.order_no""",
                (draw_phase,),
            ).fetchall()
            draw_groups: dict[int, list[dict[str, Any]]] = {}
            for row in draw_rows:
                group_teams = draw_groups.setdefault(int(row["group_no"]), [])
                group_teams.append({
                    "id": row["team_id"], "team_no": row["team_no"], "name": row["name"],
                    "order_no": row["order_no"], "group_position": len(group_teams) + 1,
                })
            phase_draw = {
                "phase": draw_phase,
                "groups": [{"group_no": group_no, "teams": group_teams}
                           for group_no, group_teams in sorted(draw_groups.items())],
            }
        player_group_no = player_group_position = player_order_no = None
        if user["role"] in ("player", "player_test") and user.get("team_id"):
            player_assignment = con.execute(
                """SELECT group_no,order_no FROM phase_participants
                   WHERE phase=? AND team_id=?""",
                (state["current_phase"], user["team_id"]),
            ).fetchone()
            if player_assignment:
                player_group_no = int(player_assignment["group_no"])
                player_order_no = int(player_assignment["order_no"])
                player_group_position = con.execute(
                    """SELECT COUNT(*) FROM phase_participants
                       WHERE phase=? AND group_no=? AND order_no<=?""",
                    (state["current_phase"], player_group_no, player_order_no),
                ).fetchone()[0]
        replay_row = active_replay_for_group(con, state["current_phase"], state["group_no"])
        active_replay = None
        if replay_row:
            active_replay = {
                "scope": replay_row["scope"], "group_no": replay_row["group_no"],
                "team_id": replay_row["team_id"],
            }
            if replay_row["team_id"] is not None:
                replay_team = con.execute(
                    "SELECT name FROM teams WHERE id=?", (replay_row["team_id"],)
                ).fetchone()
                active_replay["team_name"] = replay_team["name"] if replay_team else ""
        completed_replay_team_ids = (
            completed_team_replays_for_group(con, state["current_phase"], state["group_no"])
            if state["current_phase"] in (2, 3, 4) else set()
        )
        if replay_row and replay_row["scope"] == "team" and replay_row["team_id"] is not None:
            active_group_ids = {int(replay_row["team_id"])}
        else:
            active_group_ids = set(group_team_ids(con, state["current_phase"], state["group_no"]))
            if not replay_row:
                active_group_ids.difference_update(completed_replay_team_ids)
        projection_focus_team = None
        if state["current_phase"] in (3, 4) and state["status"] == "running":
            focus_row = con.execute(
                """SELECT f.team_id,t.team_no,t.name FROM projection_focus f
                   JOIN teams t ON t.id=f.team_id
                   WHERE f.id=1 AND f.phase=? AND f.group_no=? AND f.attempt_no=?""",
                (state["current_phase"], state["group_no"], state["attempt_no"]),
            ).fetchone()
            if focus_row and int(focus_row["team_id"]) in active_group_ids:
                projection_focus_team = dict(focus_row)
        active_team = None
        if state["current_phase"] == 5 and state["group_no"] <= 12:
            active_team = next((t for t in teams if t["id"] in active_group_ids), None)
        scoring_open = False
        confirmed_count = 0
        if active_team and state["status"] == "running":
            scoring_open = judge_scoring_is_open(con, active_team["id"], state["attempt_no"])
            confirmed_count = con.execute(
                """SELECT COUNT(*) FROM judge_scores WHERE phase=5 AND team_id=? AND attempt_no=?
                   AND valid=1 AND confirmed=1""",
                (active_team["id"], state["attempt_no"]),
            ).fetchone()[0]
        my_judge_score = None
        if user["role"] == "judge" and active_team:
            score_row = con.execute(
                """SELECT professional,standard,communication,stage_presence,weighted,confirmed
                   FROM judge_scores WHERE phase=5 AND team_id=? AND judge_user_id=? AND attempt_no=? AND valid=1""",
                (active_team["id"], user["id"], state["attempt_no"]),
            ).fetchone()
            my_judge_score = dict(score_row) if score_row else None
        buzz_winner = None
        if state.get("buzz_winner_player_id"):
            row = con.execute(
                """SELECT p.name AS player_name,t.name AS team_name,t.team_no
                   FROM players p JOIN teams t ON t.id=p.team_id WHERE p.id=?""",
                (state["buzz_winner_player_id"],),
            ).fetchone()
            buzz_winner = dict(row) if row else None
        player_status = ""
        if user["role"] in ("player", "player_test") and state["current_phase"] == 4 and user.get("team_id") in direct_ids:
            player_status = "已直通第五环节，等待复活赛结束"
        my_phase1_score = None
        if user["role"] in ("player", "player_test") and user.get("player_id"):
            score_row = con.execute(
                """SELECT value FROM score_entries WHERE phase=1 AND player_id=?
                   AND kind='individual' AND valid=1 ORDER BY id DESC LIMIT 1""",
                (user["player_id"],),
            ).fetchone()
            if score_row:
                my_phase1_score = float(score_row["value"])
        return {
            "state": state, "phase_name": PHASE_NAMES[state["current_phase"]],
            "role_name": ROLE_NAMES[user["role"]], "user": user,
            "teams": teams, "total_teams": len(teams), "active_group_ids": list(active_group_ids),
            "phase_team_ids": phase_team_ids(con, state["current_phase"]),
            "phase_team_groups": phase_team_groups,
            "completed_replay_team_ids": list(completed_replay_team_ids),
            "active_team": active_team, "projection_focus_team": projection_focus_team,
            "phase_team_counts": phase_counts,
            "qualified_direct_ids": list(direct_ids), "player_status": player_status,
            "my_phase1_score": my_phase1_score,
            "elimination_announced": elimination_announced, "eliminated_count": len(eliminated_ids),
            "phase_draw": phase_draw, "player_group_no": player_group_no,
            "player_group_position": player_group_position, "player_order_no": player_order_no,
            "active_replay": active_replay,
            "buzz_winner": buzz_winner, "my_judge_score": my_judge_score,
            "judge_scoring_open": scoring_open, "judge_confirmed_count": confirmed_count,
            "server_time_ms": int(time.time() * 1000),
        }


@app.post("/api/login")
def login(payload: dict[str, Any]) -> dict[str, Any]:
    username = str(payload.get("username", "")).strip()
    password = str(payload.get("password", ""))
    if not is_supported_credential(username) or not is_supported_credential(password):
        raise HTTPException(400, "账号和密码仅支持英文、数字和符号，不支持中文或空格")
    with closing(connect()) as con:
        row = con.execute(
            "SELECT id,username,password_hash,role,team_id,player_id FROM users WHERE username=? AND enabled=1",
            (username,),
        ).fetchone()
        if not row or not password_matches(password, row["password_hash"]):
            raise HTTPException(401, "账号或密码不正确")
        token = secrets.token_urlsafe(32)
        con.execute(
            "INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)",
            (hashlib.sha256(token.encode()).hexdigest(), row["id"], int(time.time()) + SESSION_SECONDS, int(time.time())),
        )
        con.commit()
        return {
            "token": token, "expires_in": SESSION_SECONDS,
            "user": {k: row[k] for k in ("id", "username", "role", "team_id", "player_id")},
        }


@app.get("/api/me")
def me(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    return {"user": user, "role_name": ROLE_NAMES[user["role"]]}


@app.get("/api/player-test/roster")
def player_test_roster(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "player_test")
    with closing(connect()) as con:
        players = [dict(row) for row in con.execute(
            """SELECT p.id,p.team_id,t.team_no,t.name AS team_name,p.member_no,p.name,
                      u.id AS user_id,u.username AS player_username,u.enabled
               FROM users u JOIN players p ON p.id=u.player_id
               JOIN teams t ON t.id=p.team_id
               WHERE u.role='player'
               ORDER BY t.team_no,p.member_no"""
        )]
    return {"players": players, "total": len(players)}


@app.post("/api/player-test/select")
def select_player_test_identity(
    payload: dict[str, Any], authorization: str | None = Header(default=None)
) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "player_test")
    try:
        player_id = int(payload.get("player_id", 0))
    except (TypeError, ValueError):
        raise HTTPException(400, "请选择有效选手")
    with closing(connect()) as con:
        player = con.execute(
            """SELECT p.id,p.team_id,t.team_no,t.name AS team_name,p.member_no,p.name,
                      u.id AS user_id,u.username AS player_username,u.enabled
               FROM users u JOIN players p ON p.id=u.player_id
               JOIN teams t ON t.id=p.team_id
               WHERE u.role='player' AND p.id=?""",
            (player_id,),
        ).fetchone()
        if not player:
            raise HTTPException(404, "该选手尚未录入选手账号")
        if not player["enabled"]:
            raise HTTPException(409, "该选手账号已停用，不能切换测试身份")
        token_hash = hashlib.sha256(authorization[7:].strip().encode()).hexdigest()
        con.execute(
            "UPDATE sessions SET selected_player_id=? WHERE token_hash=? AND user_id=?",
            (player_id, token_hash, user["id"]),
        )
        log_action(
            con, user["id"], "切换测试选手",
            f"player_id={player_id}; team_id={player['team_id']}; member_no={player['member_no']}",
        )
        con.commit()
    selected = dict(player)
    return {
        "user": {
            **user,
            "team_id": player["team_id"],
            "player_id": player_id,
            "selected_player_id": player_id,
            "selected_member_no": player["member_no"],
            "selected_player_name": player["name"],
            "selected_player_username": player["player_username"],
            "selected_player_enabled": player["enabled"],
            "selected_team_no": player["team_no"],
            "selected_team_name": player["team_name"],
        },
        "player": selected,
    }


@app.post("/api/logout")
def logout(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    if authorization and authorization.startswith("Bearer "):
        token_hash = hashlib.sha256(authorization[7:].strip().encode()).hexdigest()
        with closing(connect()) as con:
            con.execute("DELETE FROM sessions WHERE token_hash=?", (token_hash,))
            con.commit()
    return {"ok": True}


@app.get("/api/state")
def get_state(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    return dashboard_payload(user_from_header(authorization))


@app.get("/api/players")
def list_players(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        rows = con.execute(
            """SELECT p.id,p.name,p.member_no,t.id AS team_id,t.team_no,t.name AS team_name,
                      (SELECT s.value FROM score_entries s WHERE s.phase=1 AND s.player_id=p.id
                       AND s.kind='individual' AND s.valid=1 ORDER BY s.id DESC LIMIT 1) AS phase1_score
               FROM players p JOIN teams t ON t.id=p.team_id ORDER BY t.team_no,p.member_no"""
        ).fetchall()
        return {"players": [dict(r) for r in rows]}


@app.get("/api/roster/template")
def roster_template() -> FileResponse:
    return FileResponse(
        ROOT / "名单导入模板.csv",
        media_type="text/csv; charset=utf-8",
        filename="西南大区赛选手名单导入模板.csv",
    )


@app.post("/api/roster/import")
def import_roster(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    rows = payload.get("rows")
    if not isinstance(rows, list) or len(rows) != 114:
        raise HTTPException(400, "名单必须包含38队、每队3名选手，共114行")
    normalized = []
    seen = set()
    counts: dict[int, int] = {}
    for row in rows:
        try:
            team_no = int(row["team_no"])
            member_no = int(row["member_no"])
            team_name = str(row["team_name"]).strip()
            player_name = str(row["player_name"]).strip()
        except (KeyError, TypeError, ValueError):
            raise HTTPException(400, "名单表格须包含队伍编号、队伍名称、成员序号和选手姓名")
        key = (team_no, member_no)
        if team_no not in range(1, 39) or member_no not in (1, 2, 3) or key in seen:
            raise HTTPException(400, "队号须为1至38，每队成员序号为1至3且不能重复")
        if not team_name or not player_name:
            raise HTTPException(400, "队伍名称和选手姓名不能为空")
        seen.add(key)
        counts[team_no] = counts.get(team_no, 0) + 1
        normalized.append((team_no, team_name, member_no, player_name))
    if set(counts) != set(range(1, 39)) or any(value != 3 for value in counts.values()):
        raise HTTPException(400, "名单必须完整包含38支队伍，每队恰好3名选手")
    with closing(connect()) as con:
        for team_no, team_name, member_no, player_name in normalized:
            con.execute(
                "INSERT INTO teams(team_no,name) VALUES(?,?) ON CONFLICT(team_no) DO UPDATE SET name=excluded.name",
                (team_no, team_name),
            )
            team_id = con.execute("SELECT id FROM teams WHERE team_no=?", (team_no,)).fetchone()["id"]
            con.execute(
                """INSERT INTO players(team_id,member_no,name) VALUES(?,?,?)
                   ON CONFLICT(team_id,member_no) DO UPDATE SET name=excluded.name""",
                (team_id, member_no, player_name),
            )
        log_action(con, user["id"], "导入正式队伍名单", "38支队伍，114名选手")
        con.commit()
    return {"ok": True, "teams": 38, "players": 114}


@app.get("/api/accounts")
def list_accounts(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    with closing(connect()) as con:
        rows = con.execute(
            """SELECT u.id,u.username,u.role,u.enabled,t.team_no,t.name AS team_name,
                      p.member_no,p.name AS player_name
               FROM users u LEFT JOIN teams t ON t.id=u.team_id
               LEFT JOIN players p ON p.id=u.player_id ORDER BY u.role,u.username"""
        ).fetchall()
        return {"accounts": [dict(row) for row in rows]}


@app.post("/api/accounts")
def create_account(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    username = str(payload.get("username", "")).strip()
    password = str(payload.get("password", ""))
    role = str(payload.get("role", ""))
    if len(username) < 3 or len(username) > 40 or len(password) < 8 or len(password) > 128:
        raise HTTPException(400, "账号须为3至40位，密码须为8至128位")
    if not is_supported_credential(username) or not is_supported_credential(password):
        raise HTTPException(400, "账号和密码仅支持英文、数字和符号，不支持中文或空格")
    if role not in ROLE_NAMES:
        raise HTTPException(400, "无效的账号角色")
    with closing(connect()) as con:
        team_id = player_id = None
        if role == "player":
            player_id = int(payload.get("player_id", 0))
            player = con.execute("SELECT id,team_id FROM players WHERE id=?", (player_id,)).fetchone()
            if not player:
                raise HTTPException(400, "选手账号必须关联一名选手")
            if con.execute(
                "SELECT 1 FROM users WHERE role='player' AND player_id=?", (player_id,)
            ).fetchone():
                raise HTTPException(409, "该选手已有账号；如需修改账号或密码，请重新导入选手账号 CSV")
            team_id = player["team_id"]
        try:
            con.execute(
                "INSERT INTO users(username,password_hash,role,team_id,player_id) VALUES(?,?,?,?,?)",
                (username, password_hash(password), role, team_id, player_id),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(409, "账号名已存在，或该选手已有账号")
        log_action(con, user["id"], "创建账号", f"username={username}; role={role}")
        con.commit()
    return {"ok": True}


@app.post("/api/accounts/provision-players")
def provision_player_accounts(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    credentials: list[dict[str, Any]] = []
    with closing(connect()) as con:
        players = con.execute(
            """SELECT p.id,p.team_id,p.name,p.member_no,t.team_no,t.name AS team_name
               FROM players p JOIN teams t ON t.id=p.team_id ORDER BY t.team_no,p.member_no"""
        ).fetchall()
        if len(players) != 114:
            raise HTTPException(409, "请先导入完整名单：38支队伍、114名选手")
        for ordinal, player in enumerate(players, 1):
            if con.execute(
                "SELECT 1 FROM users WHERE role='player' AND player_id=?", (player["id"],)
            ).fetchone():
                continue
            base = f"player{ordinal:03d}"
            username = base
            suffix = 1
            while con.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
                username = f"{base}_{suffix}"
                suffix += 1
            password = secrets.token_urlsafe(9)
            con.execute(
                "INSERT INTO users(username,password_hash,role,team_id,player_id) VALUES(?,?,'player',?,?)",
                (username, password_hash(password), player["team_id"], player["id"]),
            )
            credentials.append({
                "username": username, "password": password, "team_no": player["team_no"],
                "team_name": player["team_name"], "member_no": player["member_no"], "player_name": player["name"],
            })
        log_action(con, user["id"], "批量创建选手账号", f"created={len(credentials)}")
        con.commit()
    return {"created": len(credentials), "credentials": credentials}


@app.get("/api/accounts/player-template")
def player_account_template(authorization: str | None = Header(default=None)) -> Response:
    user = user_from_header(authorization)
    require_role(user, "developer")
    with closing(connect()) as con:
        players = con.execute(
            """SELECT t.team_no,t.name AS team_name,p.member_no
               FROM players p JOIN teams t ON t.id=p.team_id
               ORDER BY t.team_no,p.member_no"""
        ).fetchall()
    if len(players) != 114:
        raise HTTPException(409, "请先导入完整名单：38支队伍、114名选手")
    if len({row["team_name"] for row in players}) != 38:
        raise HTTPException(409, "队伍名称存在重复，无法按队伍名称和成员序号生成账号模板")
    members_by_team: dict[int, list[int]] = {}
    for row in players:
        members_by_team.setdefault(int(row["team_no"]), []).append(int(row["member_no"]))
    if set(members_by_team) != set(range(1, 39)) or any(sorted(numbers) != [1, 2, 3] for numbers in members_by_team.values()):
        raise HTTPException(409, "正式名单须为38支队伍、每队成员序号1至3各一名")

    output = StringIO(newline="")
    writer = csv.writer(output, lineterminator="\r\n")
    writer.writerow(("队伍名称", "成员序号", "成员账号", "账号密码"))
    writer.writerows((row["team_name"], row["member_no"], "", "") for row in players)
    filename = quote("队伍选手账号模板.csv")
    return Response(
        content="\ufeff" + output.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{filename}", "Cache-Control": "no-store"},
    )


@app.post("/api/accounts/import-players")
def import_player_accounts(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, int]:
    actor = user_from_header(authorization)
    require_role(actor, "developer")
    csv_text = payload.get("csv")
    if not isinstance(csv_text, str) or not csv_text.strip() or len(csv_text) > 200_000:
        raise HTTPException(400, "请选择有效的选手账号 CSV 文件")

    required_columns = ("队伍名称", "成员序号", "成员账号", "账号密码")
    imported: list[dict[str, Any]] = []
    seen_members: set[tuple[str, int]] = set()
    seen_usernames: set[str] = set()
    try:
        reader = csv.DictReader(StringIO(csv_text.lstrip("\ufeff"), newline=""), strict=True)
        headers = [str(value).strip() if value is not None else "" for value in (reader.fieldnames or [])]
        if len(headers) != 4 or len(set(headers)) != 4 or set(headers) != set(required_columns):
            raise HTTPException(400, "CSV表头须为：队伍名称、成员序号、成员账号、账号密码")
        reader.fieldnames = headers
        for row in reader:
            line = reader.line_num
            if None in row or any(row.get(column) is None for column in required_columns):
                raise HTTPException(400, f"第{line}行列数与表头不一致")
            team_name = str(row["队伍名称"]).strip()
            try:
                member_no = int(str(row["成员序号"]).strip())
            except ValueError:
                raise HTTPException(400, f"第{line}行成员序号须为1、2或3")
            username = str(row["成员账号"]).strip()
            password = str(row["账号密码"])
            if not team_name or member_no not in (1, 2, 3):
                raise HTTPException(400, f"第{line}行队伍名称或成员序号无效")
            if not 3 <= len(username) <= 40:
                raise HTTPException(400, f"第{line}行成员账号长度须为3至40位")
            if not 8 <= len(password) <= 128:
                raise HTTPException(400, f"第{line}行账号密码长度须为8至128位")
            if not is_supported_credential(username) or not is_supported_credential(password):
                raise HTTPException(400, f"第{line}行成员账号和密码只能使用英文、数字和符号")
            member_key = (team_name, member_no)
            username_key = username.casefold()
            if member_key in seen_members:
                raise HTTPException(400, f"第{line}行队伍成员重复")
            if username_key in seen_usernames:
                raise HTTPException(400, f"第{line}行成员账号重复")
            seen_members.add(member_key)
            seen_usernames.add(username_key)
            imported.append({
                "team_name": team_name,
                "member_no": member_no,
                "username": username,
                "username_key": username_key,
                "password": password,
            })
    except csv.Error:
        raise HTTPException(400, "CSV格式有误，请使用本系统下载的模板")

    if len(imported) != 114:
        raise HTTPException(400, f"账号文件须完整包含114名选手，当前为{len(imported)}行")

    created = updated = 0
    try:
        with closing(connect()) as con:
            player_rows = con.execute(
                """SELECT p.id,p.team_id,p.member_no,t.name AS team_name
                   FROM players p JOIN teams t ON t.id=p.team_id
                   ORDER BY t.team_no,p.member_no"""
            ).fetchall()
            if len(player_rows) != 114:
                raise HTTPException(409, "请先导入完整名单：38支队伍、114名选手")
            if len({row["team_name"] for row in player_rows}) != 38:
                raise HTTPException(409, "队伍名称存在重复，无法按队伍名称和成员序号识别选手")

            roster = {
                (row["team_name"], int(row["member_no"])): (int(row["id"]), int(row["team_id"]))
                for row in con.execute(
                    """SELECT p.id,p.team_id,p.member_no,t.name AS team_name,t.team_no
                       FROM players p JOIN teams t ON t.id=p.team_id"""
                )
            }
            if len(roster) != 114 or seen_members != set(roster):
                raise HTTPException(400, "账号文件中的队伍名称和成员序号须与当前114人正式名单完全一致")

            player_ids = {player_id for player_id, _ in roster.values()}
            existing_by_player: dict[int, sqlite3.Row] = {}
            for row in con.execute("SELECT id,username,role,player_id FROM users WHERE role='player' AND player_id IS NOT NULL"):
                if int(row["player_id"]) not in player_ids:
                    continue
                if int(row["player_id"]) in existing_by_player:
                    raise HTTPException(409, "检测到选手重复关联多个账号，请先处理重复账号")
                existing_by_player[int(row["player_id"])] = row

            all_users = con.execute("SELECT id,username FROM users").fetchall()
            existing_by_username: dict[str, list[sqlite3.Row]] = {}
            for row in all_users:
                existing_by_username.setdefault(str(row["username"]).casefold(), []).append(row)

            for item in imported:
                player_id, team_id = roster[(item["team_name"], item["member_no"])]
                item["player_id"] = player_id
                item["team_id"] = team_id
                current = existing_by_player.get(player_id)
                for collision in existing_by_username.get(item["username_key"], []):
                    if current is None or int(collision["id"]) != int(current["id"]):
                        raise HTTPException(409, f"成员账号已被其他账号使用：{item['username']}")
                item["password_hash"] = password_hash(item["password"])

            changed_user_ids: list[int] = []
            for item in imported:
                current = existing_by_player.get(item["player_id"])
                if current:
                    con.execute(
                        """UPDATE users SET username=?,password_hash=?,team_id=?,enabled=1
                           WHERE id=?""",
                        (item["username"], item["password_hash"], item["team_id"], current["id"]),
                    )
                    changed_user_ids.append(int(current["id"]))
                    updated += 1
                else:
                    cursor = con.execute(
                        """INSERT INTO users(username,password_hash,role,team_id,player_id,enabled)
                           VALUES(?,?,'player',?,?,1)""",
                        (item["username"], item["password_hash"], item["team_id"], item["player_id"]),
                    )
                    changed_user_ids.append(int(cursor.lastrowid))
                    created += 1
            if changed_user_ids:
                con.executemany("DELETE FROM sessions WHERE user_id=?", [(user_id,) for user_id in changed_user_ids])
            log_action(con, actor["id"], "批量导入选手账号", f"created={created}; updated={updated}")
            con.commit()
    except sqlite3.IntegrityError:
        raise HTTPException(409, "账号导入发生冲突，整批未保存；请检查账号名是否重复")
    return {"created": created, "updated": updated, "total": len(imported)}


@app.get("/api/logs")
def list_logs(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        rows = con.execute(
            """SELECT l.id,l.action,l.details,l.created_at,u.username
               FROM operation_log l LEFT JOIN users u ON u.id=l.actor_id
               ORDER BY l.id DESC LIMIT 100"""
        ).fetchall()
        return {"logs": [dict(row) for row in rows]}


@app.get("/api/questions/list")
def list_questions(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        rows = con.execute(
            "SELECT id,phase,prompt,answer,options,tier,enabled FROM questions ORDER BY phase,id DESC"
        ).fetchall()
        questions = [dict(row) for row in rows]
        for question in questions:
            question["options"] = json.loads(question["options"] or "[]")
        return {"questions": questions}


def parse_phase1_score(raw: Any, prefix: str = "") -> float:
    try:
        if isinstance(raw, bool):
            raise ValueError
        score = float(raw)
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, prefix + "第一环节个人分数必须在0到100之间")
    if not 0 <= score <= 100:
        raise HTTPException(400, prefix + "第一环节个人分数必须在0到100之间")
    return score


def phase1_entry_state(con: sqlite3.Connection) -> dict[str, Any]:
    state = read_state(con)
    if state["current_phase"] != 1 or state["status"] not in ("running", "pending_settlement", "settled"):
        raise HTTPException(409, "第一环节当前不在录分或结算复核状态")
    return state


def replace_phase1_scores(
    con: sqlite3.Connection, scores: list[tuple[int, int, float]], actor_id: int
) -> None:
    con.executemany(
        """UPDATE score_entries SET valid=0
           WHERE phase=1 AND kind='individual' AND player_id=? AND valid=1""",
        [(player_id,) for player_id, _, _ in scores],
    )
    now = int(time.time())
    con.executemany(
        """INSERT INTO score_entries(phase,team_id,player_id,attempt_no,value,kind,created_by,created_at)
           VALUES(1,?,?,1,?,'individual',?,?)""",
        [(team_id, player_id, score, actor_id, now) for player_id, team_id, score in scores],
    )


def require_phase1_scores_complete(con: sqlite3.Connection) -> None:
    count = con.execute(
        """SELECT COUNT(DISTINCT p.id) FROM players p JOIN score_entries s ON s.player_id=p.id
           WHERE s.phase=1 AND s.kind='individual' AND s.valid=1"""
    ).fetchone()[0]
    if count != 114:
        raise HTTPException(409, f"第一环节须录入全部114名选手成绩（已录入 {count}/114）")


@app.post("/api/scores/phase1")
async def enter_phase1_score(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    try:
        participant_id = int(payload.get("participant_id", 0))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, "请选择有效的选手")
    score = parse_phase1_score(payload.get("score"))
    with closing(connect()) as con:
        state = phase1_entry_state(con)
        player = con.execute("SELECT id,team_id FROM players WHERE id=?", (participant_id,)).fetchone()
        if not player:
            raise HTTPException(404, "未找到该选手")
        replace_phase1_scores(con, [(participant_id, player["team_id"], score)], user["id"])
        if state["status"] == "settled":
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
        log_action(con, user["id"], "录入第一环节选手成绩", f"player_id={participant_id}; score={score}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/scores/phase1/import")
async def import_phase1_scores(
    payload: dict[str, Any], authorization: str | None = Header(default=None)
) -> dict[str, int]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    csv_text = payload.get("csv")
    if not isinstance(csv_text, str) or not csv_text.strip() or len(csv_text) > 100_000:
        raise HTTPException(400, "请选择一份有效的成绩 CSV 文件")
    with closing(connect()) as con:
        state = phase1_entry_state(con)
        roster = {
            (row["team_no"], row["member_no"]): (row["id"], row["team_id"])
            for row in con.execute(
                """SELECT p.id,p.team_id,p.member_no,t.team_no FROM players p
                   JOIN teams t ON t.id=p.team_id"""
            )
        }
        scores: list[tuple[int, int, float]] = []
        seen: set[tuple[int, int]] = set()
        try:
            reader = csv.DictReader(StringIO(csv_text.lstrip("\ufeff")), strict=True)
            header = reader.fieldnames or []
            team_column = next((name for name in ("队伍编号", "队号", "team_no") if name in header), None)
            member_column = next((name for name in ("成员序号", "member_no") if name in header), None)
            score_column = next((name for name in ("个人得分", "第一环节个人分数", "成绩", "score") if name in header), None)
            if len(set(header)) != len(header) or not all((team_column, member_column, score_column)):
                raise HTTPException(400, "成绩表格列须包含队伍编号、成员序号和个人得分")
            for row in reader:
                prefix = f"第 {reader.line_num} 行："
                if None in row or any(value is None for value in row.values()):
                    raise HTTPException(400, prefix + "列数与表头不符")
                try:
                    key = (int(row[team_column]), int(row[member_column]))
                except ValueError:
                    raise HTTPException(400, prefix + "队号和成员序号须为整数")
                if key not in roster:
                    raise HTTPException(400, prefix + "队号和成员序号在当前名单中不存在")
                if key in seen:
                    raise HTTPException(400, prefix + "同一选手在文件中出现多次")
                seen.add(key)
                if row[score_column].strip():
                    player_id, team_id = roster[key]
                    scores.append((player_id, team_id, parse_phase1_score(row[score_column], prefix)))
        except csv.Error:
            raise HTTPException(400, "成绩 CSV 格式有误，请使用本系统的模板")
        if not scores:
            raise HTTPException(400, "文件中没有填写任何分数")
        replace_phase1_scores(con, scores, user["id"])
        if state["status"] == "settled":
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
        log_action(con, user["id"], "批量录入第一环节成绩", f"导入 {len(scores)} 名选手分数")
        con.commit()
    await broadcast_state()
    return {"imported": len(scores)}


@app.post("/api/scores/team")
async def enter_team_score(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    phase = int(payload.get("phase", 0))
    team_id = int(payload.get("team_id", 0))
    value = float(payload.get("value", 0))
    kind = str(payload.get("kind", "score"))
    note = str(payload.get("note", ""))[:300]
    if phase not in (2, 3, 4):
        raise HTTPException(400, "该接口仅用于第二至第四环节")
    if kind != ("score" if phase == 4 else "answer"):
        raise HTTPException(400, "本环节成绩类型无效，请使用对应的计分流程")
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != phase or state["status"] != "running":
            raise HTTPException(409, "当前环节不在计分状态")
        membership = con.execute(
            "SELECT group_no FROM phase_participants WHERE phase=? AND team_id=?", (phase, team_id)
        ).fetchone()
        if not membership or membership["group_no"] != state["group_no"]:
            raise HTTPException(400, "只能录入当前上场组的成绩")
        replay = active_replay_for_group(con, phase, state["group_no"])
        if replay and replay["scope"] == "team" and team_id != replay["team_id"]:
            raise HTTPException(409, "当前仅允许录入正在重赛队伍的成绩")
        if phase in (3, 4) and not replay and team_id in completed_team_replays_for_group(con, phase, state["group_no"]):
            raise HTTPException(409, "该队伍已完成单队重赛，不能重复录入本组成绩")
        if phase == 2 and kind == "answer" and value not in (10, -10):
            raise HTTPException(400, "第二环节答对加10分，答错扣10分")
        if phase == 4 and kind == "score" and (value < 0 or value > 12 or not value.is_integer()):
            raise HTTPException(400, "复活赛成绩为12道题的答对题数，须为0到12的整数")
        if phase == 3 and kind == "answer":
            assigned = con.execute(
                """SELECT q.tier FROM question_assignments a JOIN questions q ON q.id=a.question_id
                   WHERE a.phase=3 AND a.group_no=? AND a.attempt_no=? AND a.team_id=? AND a.valid=1
                   ORDER BY a.id DESC LIMIT 1""",
                (state["group_no"], state["attempt_no"], team_id),
            ).fetchone()
            if not assigned or value not in (-assigned["tier"], assigned["tier"]):
                raise HTTPException(409, "第三环节答对得所选档位分，答错或未答扣所选档位分")
        if phase in (3, 4) and kind in ("answer", "score"):
            existing_score = con.execute(
                """SELECT 1 FROM score_entries WHERE phase=? AND group_no=? AND attempt_no=?
                   AND team_id=? AND kind IN (?, 'override') AND valid=1 LIMIT 1""",
                (phase, state["group_no"], state["attempt_no"], team_id, kind),
            ).fetchone()
            if existing_score:
                raise HTTPException(409, "本队本轮已有记录；如需重做请使用重赛并重新判分")
        con.execute(
            """INSERT INTO score_entries(phase,team_id,group_no,attempt_no,value,kind,note,created_by,created_at)
               VALUES(?,?,?,?,?,?,?,?,?)""",
            (phase, team_id, state["group_no"], state["attempt_no"], value, kind, note, user["id"], int(time.time())),
        )
        log_action(con, user["id"], "录入队伍环节成绩", f"phase={phase}; team_id={team_id}; value={value}; {note}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/scores/adjust")
async def adjust_score(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    phase = int(payload.get("phase", 0))
    team_id = int(payload.get("team_id", 0))
    try:
        value = float(payload.get("value", 0))
    except (TypeError, ValueError):
        raise HTTPException(400, "分数调整值必须是数字")
    note = str(payload.get("note", "")).strip()
    if phase not in (1, 2, 3, 4, 5) or not note or not math.isfinite(value):
        raise HTTPException(400, "请选择环节并填写调整原因")
    with closing(connect()) as con:
        if not con.execute("SELECT 1 FROM teams WHERE id=?", (team_id,)).fetchone():
            raise HTTPException(404, "未找到队伍")
        state = read_state(con)
        if state["current_phase"] != phase or state["status"] not in ("running", "pending_settlement", "settled"):
            raise HTTPException(409, "只能修正当前环节的分数")
        group_no = int(state["group_no"])
        attempt_no = int(state["attempt_no"])
        if phase > 1:
            membership = con.execute(
                "SELECT group_no FROM phase_participants WHERE phase=? AND team_id=?", (phase, team_id)
            ).fetchone()
            if not membership:
                raise HTTPException(400, "该队伍未参加当前环节")
            group_no = int(membership["group_no"])
            fallback_attempt = int(state["attempt_no"]) if group_no == state["group_no"] else active_attempt(con, phase, group_no)
            attempt_no = active_team_attempt(con, phase, group_no, team_id, fallback_attempt)
        if phase == 5:
            judge_values = [float(row[0]) for row in con.execute(
                """SELECT weighted FROM judge_scores WHERE phase=5 AND team_id=? AND attempt_no=?
                   AND valid=1 AND confirmed=1 ORDER BY weighted""",
                (team_id, attempt_no),
            )]
            if len(judge_values) != 30:
                raise HTTPException(409, "收齐该队30位评委评分后才能修正第五环节分数")
            average = sum(judge_values[6:-6]) / 18
            override = con.execute(
                """SELECT id,value FROM score_entries WHERE phase=5 AND team_id=?
                   AND kind='override' AND valid=1 ORDER BY id DESC LIMIT 1""",
                (team_id,),
            ).fetchone()
            base_score = float(override["value"]) if override else average
            previous_adjustment = con.execute(
                """SELECT COALESCE(SUM(value),0) FROM score_entries
                   WHERE phase=5 AND team_id=? AND kind='adjustment' AND valid=1
                   AND (? IS NULL OR id>?)""",
                (team_id, override["id"] if override else None, override["id"] if override else None),
            ).fetchone()[0]
            if not 0 <= base_score + previous_adjustment + value <= 100:
                raise HTTPException(400, "修正后第五环节评委平均分须在0到100之间")
        con.execute(
            """INSERT INTO score_entries(phase,team_id,group_no,attempt_no,value,kind,note,created_by,created_at)
               VALUES(?,?,?,?,?,'adjustment',?,?,?)""",
            (phase, team_id, group_no, attempt_no, value, note[:300], user["id"], int(time.time())),
        )
        log_action(con, user["id"], "修正队伍分数", f"phase={phase}; team_id={team_id}; delta={value}; {note}")
        if state["status"] == "settled":
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
            if phase <= 4:
                con.execute("DELETE FROM elimination_announcements WHERE phase=?", (phase,))
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/scores/override")
async def override_team_score(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    try:
        phase = int(payload.get("phase", 0))
        team_id = int(payload.get("team_id", 0))
        value = float(payload.get("value", 0))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, "环节、队伍和成绩须为有效数字")
    note = str(payload.get("note", "")).strip()
    if phase not in (2, 3, 4, 5) or not note or not math.isfinite(value):
        raise HTTPException(400, "请选择环节、填写成绩和强制录入原因")
    if phase == 2 and (not -100 <= value <= 100 or not math.isclose(value / 10, round(value / 10), abs_tol=1e-9)):
        raise HTTPException(400, "第二环节强制成绩须为-100到100之间的10分倍数")
    if phase == 3 and (not -30 <= value <= 30 or not math.isclose(value / 10, round(value / 10), abs_tol=1e-9)):
        raise HTTPException(400, "第三环节强制成绩须为-30到30之间的10分倍数")
    if phase == 4 and (not 0 <= value <= 12 or not value.is_integer()):
        raise HTTPException(400, "第四环节强制成绩须为0到12之间的整数题数")
    if phase == 5 and not 0 <= value <= 100:
        raise HTTPException(400, "第五环节强制成绩须为0到100")
    with closing(connect()) as con:
        if not con.execute("SELECT 1 FROM teams WHERE id=?", (team_id,)).fetchone():
            raise HTTPException(404, "未找到队伍")
        state = read_state(con)
        if state["current_phase"] != phase or state["status"] not in ("running", "pending_settlement", "settled"):
            raise HTTPException(409, "只能在当前环节进行强制录分或结算复核")
        membership = con.execute(
            "SELECT group_no FROM phase_participants WHERE phase=? AND team_id=?", (phase, team_id)
        ).fetchone()
        if not membership:
            raise HTTPException(400, "该队伍未参加当前环节")
        group_no = int(membership["group_no"])
        fallback_attempt = int(state["attempt_no"]) if group_no == state["group_no"] else active_attempt(con, phase, group_no)
        attempt_no = active_team_attempt(con, phase, group_no, team_id, fallback_attempt)
        con.execute(
            """INSERT INTO score_entries(phase,team_id,group_no,attempt_no,value,kind,note,created_by,created_at)
               VALUES(?,?,?,?,?,'override',?,?,?)""",
            (phase, team_id, group_no, attempt_no, value, note[:300], user["id"], int(time.time())),
        )
        log_action(con, user["id"], "开发者强制录入环节成绩",
                   f"phase={phase}; team_id={team_id}; score={value}; {note}")
        if state["status"] == "settled":
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
            if phase <= 4:
                con.execute("DELETE FROM elimination_announcements WHERE phase=?", (phase,))
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/scores/override/import")
async def import_override_scores(
    payload: dict[str, Any], authorization: str | None = Header(default=None)
) -> dict[str, int]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    try:
        phase = int(payload.get("phase", 0))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, "环节编号无效")
    csv_text = payload.get("csv")
    if phase not in (2, 3, 4, 5):
        raise HTTPException(400, "成绩修正模板仅适用于第二至第五环节")
    if not isinstance(csv_text, str) or not csv_text.strip() or len(csv_text) > 100_000:
        raise HTTPException(400, "请选择一份有效的成绩 CSV 文件")

    score_key = {2: "phase2", 3: "phase3", 4: "phase4", 5: "judge_average"}[phase]
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != phase or state["status"] not in ("running", "pending_settlement", "settled"):
            raise HTTPException(409, "只能修正当前环节的成绩")
        current_scores = {
            int(team["id"]): team[score_key]
            for team in score_snapshot(con)
        }
        participants = {
            int(row["team_no"]): {
                "team_id": int(row["team_id"]), "name": row["name"],
                "group_no": int(row["group_no"]),
            }
            for row in con.execute(
                """SELECT t.id AS team_id,t.team_no,t.name,p.group_no
                   FROM phase_participants p JOIN teams t ON t.id=p.team_id WHERE p.phase=?""",
                (phase,),
            )
        }
        updates: list[tuple[int, int, float, str]] = []
        seen: set[int] = set()
        skipped = 0
        try:
            reader = csv.DictReader(StringIO(csv_text.lstrip("\ufeff")), strict=True)
            required = {"环节编号", "队伍编号", "队伍名称", "当前环节成绩", "设定后的环节分", "强制录入原因"}
            header = reader.fieldnames or []
            if len(set(header)) != len(header) or not required.issubset(header):
                raise HTTPException(400, "表格列不完整，请使用当前环节下载的成绩模板")
            for row in reader:
                prefix = f"第 {reader.line_num} 行："
                if None in row or any(value is None for value in row.values()):
                    raise HTTPException(400, prefix + "列数与表头不符")
                target_text = (row["设定后的环节分"] or "").strip()
                if not target_text:
                    skipped += 1
                    continue
                try:
                    row_phase = int((row["环节编号"] or "").strip())
                    team_no = int((row["队伍编号"] or "").strip())
                    value = float(target_text)
                except (ValueError, TypeError, OverflowError):
                    raise HTTPException(400, prefix + "环节、队号和目标成绩须为有效数字")
                if row_phase != phase:
                    raise HTTPException(400, prefix + "模板所属环节与当前环节不一致")
                if not math.isfinite(value):
                    raise HTTPException(400, prefix + "目标成绩须为有限数字")
                participant = participants.get(team_no)
                if not participant:
                    raise HTTPException(400, prefix + "队伍不属于当前环节")
                team_id = participant["team_id"]
                if team_id in seen:
                    raise HTTPException(400, prefix + "同一队伍在文件中出现多次")
                seen.add(team_id)
                if (row["队伍名称"] or "").strip() != participant["name"]:
                    raise HTTPException(400, prefix + "队伍名称与当前名单不一致")
                baseline = current_scores.get(team_id)
                baseline_text = (row["当前环节成绩"] or "").strip()
                if baseline is None:
                    if baseline_text:
                        raise HTTPException(409, prefix + "当前成绩已变化，请重新下载模板")
                else:
                    try:
                        template_baseline = float(baseline_text)
                    except (ValueError, TypeError, OverflowError):
                        raise HTTPException(409, prefix + "模板基准成绩无效，请重新下载模板")
                    if not math.isfinite(template_baseline) or not math.isclose(
                        template_baseline, float(baseline), abs_tol=1e-9
                    ):
                        raise HTTPException(409, prefix + "当前成绩已变化，请重新下载模板")
                if math.isclose(value, float(baseline or 0), abs_tol=1e-9) and baseline is not None:
                    skipped += 1
                    continue
                if phase == 2 and (not -100 <= value <= 100 or not math.isclose(value / 10, round(value / 10), abs_tol=1e-9)):
                    raise HTTPException(400, prefix + "第二环节成绩须为-100到100之间的10分倍数")
                if phase == 3 and (not -30 <= value <= 30 or not math.isclose(value / 10, round(value / 10), abs_tol=1e-9)):
                    raise HTTPException(400, prefix + "第三环节成绩须为-30到30之间的10分倍数")
                if phase == 4 and (not 0 <= value <= 12 or not value.is_integer()):
                    raise HTTPException(400, prefix + "第四环节成绩须为0到12之间的整数题数")
                if phase == 5 and not 0 <= value <= 100:
                    raise HTTPException(400, prefix + "第五环节成绩须为0到100")
                note = (row["强制录入原因"] or "").strip()
                if len(note) > 300:
                    raise HTTPException(400, prefix + "强制录入原因不能超过300字")
                if not note:
                    note = "CSV批量成绩修正"
                updates.append((team_id, participant["group_no"], value, note))
        except csv.Error:
            raise HTTPException(400, "成绩 CSV 格式有误，请使用本系统的模板")

        if not updates:
            raise HTTPException(400, "没有需要修正的目标成绩")
        prepared_updates: list[tuple[int, int, int, float, str]] = []
        for team_id, group_no, value, note in updates:
            fallback_attempt = (
                int(state["attempt_no"]) if group_no == state["group_no"]
                else active_attempt(con, phase, group_no)
            )
            attempt_no = active_team_attempt(con, phase, group_no, team_id, fallback_attempt)
            prepared_updates.append((team_id, group_no, attempt_no, value, note))
        for team_id, group_no, attempt_no, value, note in prepared_updates:
            replaced_count = con.execute(
                "UPDATE score_entries SET valid=0 WHERE phase=? AND team_id=? AND valid=1",
                (phase, team_id),
            ).rowcount
            con.execute(
                """INSERT INTO score_entries(phase,team_id,group_no,attempt_no,value,kind,note,created_by,created_at)
                   VALUES(?,?,?,?,?,'override',?,?,?)""",
                (phase, team_id, group_no, attempt_no, value, note, user["id"], int(time.time())),
            )
            log_action(
                con, user["id"], "开发者批量强制录入环节成绩",
                f"phase={phase}; team_id={team_id}; score={value}; replaced_entries={replaced_count}; {note}",
            )
        if state["status"] == "settled":
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
            if phase <= 4:
                con.execute("DELETE FROM elimination_announcements WHERE phase=?", (phase,))
        con.commit()
    await broadcast_state()
    return {"updated": len(updates), "skipped": skipped}


@app.post("/api/projection/focus-team")
async def set_projection_focus_team(
    payload: dict[str, Any], authorization: str | None = Header(default=None)
) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    try:
        team_id = int(payload.get("team_id", 0))
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, "请先选择一支队伍")
    with closing(connect()) as con:
        state = read_state(con)
        phase = int(state["current_phase"])
        if phase not in (3, 4) or state["status"] != "running":
            raise HTTPException(409, "仅在第三或第四环节进行中时可更新投屏答题队伍")
        membership = con.execute(
            "SELECT group_no FROM phase_participants WHERE phase=? AND team_id=?", (phase, team_id)
        ).fetchone()
        if not membership or int(membership["group_no"]) != int(state["group_no"]):
            raise HTTPException(400, "只能显示当前组的队伍")
        replay = active_replay_for_group(con, phase, int(state["group_no"]))
        if replay and replay["scope"] == "team" and int(replay["team_id"]) != team_id:
            raise HTTPException(400, "当前为单队重赛，只能显示重赛队伍")
        if not replay and team_id in completed_team_replays_for_group(con, phase, int(state["group_no"])):
            raise HTTPException(400, "该队伍已完成单队重赛，不能设为当前答题队伍")
        con.execute(
            """INSERT INTO projection_focus(id,phase,group_no,attempt_no,team_id,updated_at)
               VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
               phase=excluded.phase,group_no=excluded.group_no,attempt_no=excluded.attempt_no,
               team_id=excluded.team_id,updated_at=excluded.updated_at""",
            (phase, int(state["group_no"]), int(state["attempt_no"]), team_id, int(time.time())),
        )
        log_action(con, user["id"], "更新投屏当前答题队伍", f"phase={phase}; team_id={team_id}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/phase/start")
async def start_phase(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["status"] != "not_started":
            raise HTTPException(409, "当前环节状态不允许开始")
        phase, group_no = state["current_phase"], state["group_no"]
        attempt = current_attempt(con, phase, group_no)
        if phase in (2, 4):
            assigned = con.execute(
                """SELECT 1 FROM question_assignments WHERE phase=? AND group_no=?
                   AND attempt_no=? AND valid=1 LIMIT 1""",
                (phase, group_no, attempt),
            ).fetchone()
            if not assigned:
                draw_questions(con, phase, group_no, attempt, group_team_ids(con, phase, group_no))
        con.execute("UPDATE event_state SET attempt_no=? WHERE id=1", (attempt,))
        con.execute(
            "UPDATE event_state SET status='running',countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL WHERE id=1"
        )
        log_action(con, user["id"], "开始环节", f"phase={state['current_phase']}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/phase/complete-group")
async def complete_group(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["status"] != "running":
            raise HTTPException(409, "当前环节没有进行中的组")
        phase, group_no = state["current_phase"], state["group_no"]
        if phase == 1:
            require_phase1_scores_complete(con)
        if phase == 2 and state["current_question_no"] <= 10:
            raise HTTPException(409, "第二环节10道抢答题尚未完成")
        replay = active_replay_for_group(con, phase, group_no)
        replay_teams = (
            [int(replay["team_id"])]
            if replay and replay["scope"] == "team" and replay["team_id"] is not None
            else group_team_ids(con, phase, group_no)
        )
        if phase == 3:
            for team_id in replay_teams:
                team_attempt = active_team_attempt(con, phase, group_no, team_id, int(state["attempt_no"]))
                has_question = con.execute(
                    """SELECT 1 FROM question_assignments WHERE phase=3 AND group_no=? AND team_id=?
                       AND attempt_no=? AND valid=1 LIMIT 1""",
                    (group_no, team_id, team_attempt),
                ).fetchone()
                if not has_question:
                    raise HTTPException(409, "本组仍有队伍未选档位并抽题")
                has_score = con.execute(
                    """SELECT 1 FROM score_entries WHERE phase=3 AND group_no=? AND team_id=?
                       AND attempt_no=? AND kind='answer' AND valid=1 LIMIT 1""",
                    (group_no, team_id, team_attempt),
                ).fetchone()
                if not has_score:
                    raise HTTPException(409, "本组仍有队伍未完成答题判分")
        if phase == 4:
            for team_id in replay_teams:
                team_attempt = active_team_attempt(con, phase, group_no, team_id, int(state["attempt_no"]))
                has_score = con.execute(
                    """SELECT 1 FROM score_entries WHERE phase=4 AND group_no=? AND team_id=?
                       AND attempt_no=? AND kind='score' AND valid=1 LIMIT 1""",
                    (group_no, team_id, team_attempt),
                ).fetchone()
                if not has_score:
                    raise HTTPException(409, "本组仍有队伍未录入复活赛答对题数")
        if state["current_phase"] == 5:
            active = con.execute(
                "SELECT team_id FROM phase_participants WHERE phase=5 AND group_no=?", (state["group_no"],)
            ).fetchone()
            if active:
                confirmed = con.execute(
                    """SELECT COUNT(*) FROM judge_scores WHERE phase=5 AND team_id=? AND attempt_no=?
                       AND valid=1 AND confirmed=1""",
                    (active["team_id"], state["attempt_no"]),
                ).fetchone()[0]
                if confirmed != 30:
                    raise HTTPException(409, f"该队伍尚有评委未确认（{confirmed}/30）")
        replay = con.execute(
            """SELECT * FROM replay_backups WHERE phase=? AND group_no=? AND to_attempt=?
               AND restored_at IS NULL AND completed_at IS NULL ORDER BY id DESC LIMIT 1""",
            (phase, group_no, state["attempt_no"]),
        ).fetchone()
        if replay:
            con.execute(
                "UPDATE replay_backups SET completed_at=? WHERE batch_id=? AND group_no=? AND completed_at IS NULL",
                (int(time.time()), replay["batch_id"], group_no),
            )
        if replay and replay["scope"] == "team":
            if phase == 5 and replay["prior_status"] == "running" and replay["prior_group_no"] == group_no:
                con.execute(
                    """UPDATE event_state SET status='running',group_no=?,attempt_no=?,current_question_no=?,
                       countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL WHERE id=1""",
                    (group_no, replay["to_attempt"], replay["prior_current_question_no"]),
                )
            else:
                resumed_status = "pending_settlement" if replay["prior_status"] == "settled" else replay["prior_status"]
                con.execute(
                    """UPDATE event_state SET status=?,group_no=?,attempt_no=?,current_question_no=?,
                       countdown_end_ms=NULL,buzz_winner_team_id=?,buzz_winner_player_id=? WHERE id=1""",
                    (resumed_status, replay["prior_group_no"], replay["prior_attempt_no"],
                     replay["prior_current_question_no"], replay["prior_buzz_winner_team_id"],
                     replay["prior_buzz_winner_player_id"]),
                )
        elif replay and replay["scope"] == "group" and replay["prior_status"] in ("pending_settlement", "settled"):
            final_attempt = state["attempt_no"] if group_no == replay["prior_group_no"] else replay["prior_attempt_no"]
            con.execute(
                """UPDATE event_state SET status='pending_settlement',group_no=?,attempt_no=?,current_question_no=?,
                   countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL WHERE id=1""",
                (replay["prior_group_no"], final_attempt, replay["prior_current_question_no"]),
            )
        elif replay and replay["scope"] == "group" and replay["prior_group_no"] != group_no:
            resume_group = int(replay["prior_group_no"])
            resume_attempt = int(replay["prior_attempt_no"])
            con.execute(
                """UPDATE event_state SET group_no=?,attempt_no=?,status='running',current_question_no=?,
                   countdown_end_ms=NULL,buzz_winner_team_id=?,buzz_winner_player_id=? WHERE id=1""",
                (resume_group, resume_attempt, replay["prior_current_question_no"],
                 replay["prior_buzz_winner_team_id"], replay["prior_buzz_winner_player_id"]),
            )
        elif state["group_no"] < state["group_count"]:
            next_group = state["group_no"] + 1
            phase_replay = con.execute(
                """SELECT to_attempt FROM replay_backups WHERE phase=? AND group_no=? AND scope='phase'
                   AND restored_at IS NULL AND completed_at IS NULL ORDER BY id DESC LIMIT 1""",
                (phase, next_group),
            ).fetchone()
            next_attempt = int(phase_replay["to_attempt"]) if phase_replay else active_attempt(con, phase, next_group)
            if phase in (2, 4) and not con.execute(
                """SELECT 1 FROM question_assignments WHERE phase=? AND group_no=? AND attempt_no=?
                   AND valid=1 LIMIT 1""",
                (phase, next_group, next_attempt),
            ).fetchone():
                draw_questions(con, phase, next_group, next_attempt, group_team_ids(con, phase, next_group))
            con.execute(
                """UPDATE event_state SET group_no=?,attempt_no=?,current_question_no=1,
                   buzz_winner_team_id=NULL,buzz_winner_player_id=NULL,countdown_end_ms=NULL WHERE id=1""",
                (next_group, next_attempt),
            )
        else:
            con.execute("UPDATE event_state SET status='pending_settlement' WHERE id=1")
        log_action(con, user["id"], "完成当前组", f"phase={state['current_phase']}; group={state['group_no']}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


def set_phase_participants(con: sqlite3.Connection, phase: int, teams: list[dict[str, Any]], group_size: int) -> None:
    con.execute("DELETE FROM phase_participants WHERE phase=?", (phase,))
    for index, team in enumerate(teams):
        con.execute(
            "INSERT INTO phase_participants(phase,team_id,group_no,order_no) VALUES(?,?,?,?)",
            (phase, team["id"], index // group_size + 1, index + 1),
        )


def settle_phase(con: sqlite3.Connection, phase: int) -> None:
    scores = score_snapshot(con)
    by_id = {t["id"]: t for t in scores}
    if phase == 1:
        require_phase1_scores_complete(con)
        ordered = sorted(scores, key=lambda t: (-t["phase1"], t["team_no"]))
        qualifiers = ordered[:32]
        random.shuffle(qualifiers)
        set_phase_participants(con, 2, qualifiers, 8)
    elif phase == 2:
        ids = phase_team_ids(con, 2)
        ordered = sorted((by_id[i] for i in ids), key=lambda t: (-t["prelim_total"], t["team_no"]))
        qualifiers = ordered[:24]
        random.shuffle(qualifiers)
        set_phase_participants(con, 3, qualifiers, 8)
    elif phase == 3:
        ordered = sorted(scores, key=lambda t: (-t["prelim_total"], t["team_no"]))
        direct, revival = ordered[:10], ordered[10:26]
        con.execute(
            "UPDATE event_state SET qualified_direct_json=?,qualified_revival_json=? WHERE id=1",
            (json.dumps([t["id"] for t in direct]), json.dumps([t["id"] for t in revival])),
        )
        random.shuffle(revival)
        set_phase_participants(con, 4, revival, 8)
    elif phase == 4:
        state = read_state(con)
        direct_ids = json.loads(state["qualified_direct_json"])
        direct = sorted((by_id[i] for i in direct_ids), key=lambda t: (-t["prelim_total"], t["team_no"]))
        revival_ids = phase_team_ids(con, 4)
        revival = sorted((by_id[i] for i in revival_ids), key=lambda t: (-t["phase4"], t["team_no"]))[:2]
        finalists = direct + revival
        con.execute("UPDATE teams SET stage1_points=NULL")
        for rank, team in enumerate(direct, 1):
            con.execute("UPDATE teams SET stage1_points=? WHERE id=?", (51 - rank, team["id"]))
        for team in revival:
            con.execute("UPDATE teams SET stage1_points=? WHERE id=?", (40, team["id"]))
        random.shuffle(finalists)
        set_phase_participants(con, 5, finalists, 1)
    elif phase == 5:
        averages: list[tuple[int, float]] = []
        for team_id in phase_team_ids(con, 5):
            rows = con.execute(
                """SELECT weighted FROM judge_scores WHERE phase=5 AND team_id=?
                   AND valid=1 AND confirmed=1 ORDER BY weighted""",
                (team_id,),
            ).fetchall()
            if len(rows) != 30:
                raise HTTPException(409, "每支队伍都必须有30位评委确认后才能结算")
            average = by_id[team_id]["judge_average"]
            if average is None:
                raise HTTPException(409, "第五环节成绩尚未生成")
            averages.append((team_id, average))
        averages.sort(key=lambda item: (-item[1], item[0]))
        for rank, (team_id, _) in enumerate(averages, 1):
            stage2_points = 52 - rank * 2
            stage1_points = con.execute(
                "SELECT COALESCE(stage1_points,0) FROM teams WHERE id=?", (team_id,)
            ).fetchone()[0]
            con.execute(
                "UPDATE teams SET stage2_points=?,final_total=? WHERE id=?",
                (stage2_points, stage1_points + stage2_points, team_id),
            )


@app.post("/api/phase/settle")
async def confirm_settlement(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["status"] != "pending_settlement":
            raise HTTPException(409, "当前环节尚未进入待结算状态")
        settle_phase(con, state["current_phase"])
        con.execute("UPDATE event_state SET status='settled' WHERE id=1")
        log_action(con, user["id"], "确认环节结算", f"phase={state['current_phase']}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/phase/advance")
async def advance_phase(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["status"] != "settled":
            raise HTTPException(409, "本环节必须先由裁判确认结算")
        if state["current_phase"] >= 5:
            raise HTTPException(409, "第五环节已经结束")
        if not con.execute(
            "SELECT 1 FROM elimination_announcements WHERE phase=?", (state["current_phase"],)
        ).fetchone():
            raise HTTPException(409, "请先点击淘汰队伍，在投屏标记后再开始下一环节")
        next_phase = state["current_phase"] + 1
        con.execute(
            """UPDATE event_state SET current_phase=?,status='not_started',group_no=1,group_count=?,attempt_no=1,
               countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL,current_question_no=1 WHERE id=1""",
            (next_phase, GROUP_COUNTS[next_phase]),
        )
        log_action(con, user["id"], "进入下一环节", f"phase={next_phase}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/phase/eliminate")
async def announce_phase_eliminations(authorization: str | None = Header(default=None)) -> dict[str, int | bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        phase = int(state["current_phase"])
        if phase not in (1, 2, 3, 4):
            raise HTTPException(409, "淘汰标记只适用于第一至第四环节")
        if state["status"] != "settled":
            raise HTTPException(409, "请先完成本环节并确认结算")
        current_ids, promoted_ids = phase_elimination_sets(con, phase)
        eliminated_count = len(current_ids - promoted_ids)
        already_announced = con.execute(
            "SELECT 1 FROM elimination_announcements WHERE phase=?", (phase,)
        ).fetchone() is not None
        if not already_announced:
            con.execute(
                "INSERT INTO elimination_announcements(phase,announced_at) VALUES(?,?)",
                (phase, int(time.time())),
            )
            log_action(con, user["id"], "投屏标记淘汰队伍", f"phase={phase}; eliminated={eliminated_count}")
            con.commit()
    await broadcast_state()
    return {"ok": True, "eliminated_count": eliminated_count, "already_announced": already_announced}


@app.post("/api/competition/reset")
async def reset_competition(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    with closing(connect()) as con:
        con.execute("DELETE FROM score_entries")
        con.execute("DELETE FROM judge_scores")
        con.execute("DELETE FROM judge_scoring_windows")
        con.execute("DELETE FROM question_assignments")
        con.execute("DELETE FROM replay_backups")
        con.execute("DELETE FROM elimination_announcements")
        con.execute("UPDATE teams SET stage1_points=NULL,stage2_points=NULL,final_total=NULL")
        con.execute("DELETE FROM phase_participants")
        team_ids = [int(row["id"]) for row in con.execute("SELECT id FROM teams ORDER BY team_no")]
        con.executemany(
            "INSERT INTO phase_participants(phase,team_id,group_no,order_no) VALUES(1,?,1,?)",
            [(team_id, order_no) for order_no, team_id in enumerate(team_ids, 1)],
        )
        con.execute(
            """UPDATE event_state SET current_phase=1,status='not_started',group_no=1,group_count=1,
               attempt_no=1,countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL,
               current_question_no=1,qualified_direct_json='[]',qualified_revival_json='[]' WHERE id=1"""
        )
        log_action(con, user["id"], "重置整场比赛", "保留队伍、选手账号与题库；清空成绩、分组答题与评委记录")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/questions")
def add_question(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer")
    phase = int(payload.get("phase", 0))
    prompt = str(payload.get("prompt", "")).strip()
    answer = str(payload.get("answer", "")).strip()
    options = payload.get("options")
    if not isinstance(options, list) or len(options) != 4:
        raise HTTPException(400, "每道题必须填写4个选项")
    options = [str(option).strip() for option in options]
    if any(not option for option in options) or len({option.casefold() for option in options}) != 4:
        raise HTTPException(400, "4个选项不能为空或重复")
    if answer not in options:
        raise HTTPException(400, "正确答案必须与其中一个选项完全一致")
    tier = payload.get("tier")
    if phase not in (0, 2, 3, 4) or not prompt:
        raise HTTPException(400, "题目须选择通用题库或第二至第四环节，并填写题干")
    if phase in (0, 3) and int(tier or 0) not in (10, 20, 30):
        raise HTTPException(400, "通用题库和第三环节题目须标记10、20或30分档")
    with closing(connect()) as con:
        con.execute(
            "INSERT INTO questions(phase,prompt,answer,options,tier,created_at) VALUES(?,?,?,?,?,?)",
            (phase, prompt, answer, json.dumps(options, ensure_ascii=False), int(tier) if tier else None, int(time.time())),
        )
        log_action(con, user["id"], "添加题目", f"phase={phase}; {prompt[:80]}")
        con.commit()
    return {"ok": True}


@app.post("/api/questions/draw")
async def draw_current_questions(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        phase, group_no = state["current_phase"], state["group_no"]
        if phase not in (2, 4):
            raise HTTPException(400, "当前环节不使用题库抽题")
        replay = active_replay_for_group(con, phase, group_no)
        teams = (
            [int(replay["team_id"])]
            if replay and replay["scope"] == "team" and replay["team_id"] is not None
            else group_team_ids(con, phase, group_no)
        )
        attempt = state["attempt_no"]
        if con.execute(
            "SELECT 1 FROM question_assignments WHERE phase=? AND group_no=? AND attempt_no=? AND valid=1 LIMIT 1",
            (phase, group_no, attempt),
        ).fetchone():
            raise HTTPException(409, "本组本轮已经抽过题")
        selected = draw_questions(con, phase, group_no, attempt, teams)
        log_action(con, user["id"], "为当前组抽题", f"phase={phase}; group={group_no}; count={len(selected)}")
        con.commit()
    await broadcast_state()
    return {"ok": True, "questions_drawn": len(selected)}


@app.post("/api/phase/replay")
async def replay_group(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        phase = int(payload.get("phase", state["current_phase"]))
        scope = str(payload.get("scope", "group"))
        group_no = int(payload.get("group_no", state["group_no"]))
        team_id = int(payload.get("team_id", 0) or 0)
        if phase != state["current_phase"] or phase not in (2, 3, 4, 5):
            raise HTTPException(400, "仅支持第二至第五环节重赛")
        if state["status"] not in ("running", "pending_settlement", "settled"):
            raise HTTPException(409, "当前环节状态不允许重赛")
        if scope not in ("group", "phase", "team"):
            raise HTTPException(400, "重赛范围只能是队伍、组或整个环节")
        if scope == "team":
            membership = con.execute(
                "SELECT group_no FROM phase_participants WHERE phase=? AND team_id=?", (phase, team_id)
            ).fetchone()
            if not membership:
                raise HTTPException(400, "所选队伍未参加当前环节")
            group_no = int(membership["group_no"])
        if scope in ("group", "team") and not 1 <= group_no <= state["group_count"]:
            raise HTTPException(400, "重赛组号超出当前环节范围")
        if scope in ("group", "team") and group_no > state["group_no"]:
            raise HTTPException(409, "尚未上场的小组不能重赛")
        if con.execute(
            """SELECT 1 FROM replay_backups WHERE phase=? AND completed_at IS NULL
               AND restored_at IS NULL LIMIT 1""",
            (phase,),
        ).fetchone():
            raise HTTPException(409, "请先完成或恢复正在进行的重赛")

        con.execute("DELETE FROM elimination_announcements WHERE phase=?", (phase,))
        target_groups = list(range(1, state["group_count"] + 1)) if scope == "phase" else [group_no]
        batch_id = secrets.token_urlsafe(18)
        attempts: dict[int, int] = {}
        question_count_drawn = 0
        for target_group in target_groups:
            group_teams = group_team_ids(con, phase, target_group)
            teams = [team_id] if scope == "team" else group_teams
            if not teams or any(target_id not in group_teams for target_id in teams):
                raise HTTPException(400, f"第{target_group}组没有参赛队伍")
            to_attempt = current_attempt(con, phase, target_group) + 1
            fallback_attempt = (
                int(state["attempt_no"]) if target_group == state["group_no"]
                else active_attempt(con, phase, target_group)
            )
            for target_team_id in teams:
                from_attempt = active_team_attempt(
                    con, phase, target_group, target_team_id, fallback_attempt
                )
                con.execute(
                    """INSERT INTO replay_backups(batch_id,scope,phase,group_no,team_id,from_attempt,to_attempt,
                       prior_status,prior_group_no,prior_attempt_no,prior_current_question_no,prior_countdown_end_ms,
                       prior_buzz_winner_team_id,prior_buzz_winner_player_id,actor_id,created_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (batch_id, scope, phase, target_group, target_team_id, from_attempt, to_attempt,
                     state["status"], state["group_no"], state["attempt_no"], state["current_question_no"],
                     state["countdown_end_ms"], state["buzz_winner_team_id"],
                     state["buzz_winner_player_id"], user["id"], int(time.time())),
                )
                con.execute(
                    """UPDATE score_entries SET valid=0 WHERE phase=? AND group_no=? AND attempt_no=?
                       AND team_id=? AND valid=1""",
                    (phase, target_group, from_attempt, target_team_id),
                )
                if phase == 5:
                    con.execute(
                        """UPDATE judge_scores SET valid=0 WHERE phase=5 AND attempt_no=?
                           AND team_id=? AND valid=1""",
                        (from_attempt, target_team_id),
                    )
                if phase in (2, 3, 4):
                    con.execute(
                        """UPDATE question_assignments SET valid=0 WHERE phase=? AND group_no=?
                           AND attempt_no=? AND team_id=? AND valid=1""",
                        (phase, target_group, from_attempt, target_team_id),
                    )
            if phase in (2, 4):
                question_count_drawn += len(draw_questions(con, phase, target_group, to_attempt, teams))
            attempts[target_group] = to_attempt

        if phase == 4:
            con.execute("UPDATE teams SET stage1_points=NULL")
        elif phase == 5:
            con.execute("UPDATE teams SET stage2_points=NULL,final_total=NULL")
        first_group = 1 if scope == "phase" else target_groups[0]
        con.execute(
            """UPDATE event_state SET group_no=?,attempt_no=?,status='running',countdown_end_ms=NULL,
               buzz_winner_team_id=NULL,buzz_winner_player_id=NULL,current_question_no=1 WHERE id=1""",
            (first_group, attempts[first_group]),
        )
        action = {"phase": "重赛环节", "group": "重赛指定组", "team": "重赛指定队伍"}[scope]
        log_action(con, user["id"], action,
                   f"phase={phase}; scope={scope}; group={group_no}; team_id={team_id or ''}; batch={batch_id}")
        con.commit()
    await broadcast_state()
    return {
        "ok": True, "scope": scope, "groups": target_groups, "team_id": team_id or None,
        "questions_drawn": question_count_drawn,
    }


@app.post("/api/phase/replay/restore")
async def restore_replay(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    phase = int(payload.get("phase", 0))
    scope = str(payload.get("scope", "group"))
    group_no = int(payload.get("group_no", 0))
    team_id = int(payload.get("team_id", 0) or 0)
    if phase not in (2, 3, 4, 5) or scope not in ("group", "phase", "team"):
        raise HTTPException(400, "无效的恢复目标")
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != phase:
            raise HTTPException(409, "只能恢复当前环节的重赛成绩")
        backup = con.execute(
            """SELECT * FROM replay_backups WHERE phase=? AND restored_at IS NULL
               ORDER BY id DESC LIMIT 1""",
            (phase,),
        ).fetchone()
        if not backup:
            raise HTTPException(404, "没有可恢复的重赛记录")
        if (
            backup["scope"] != scope
            or (scope == "group" and backup["group_no"] != group_no)
            or (scope == "team" and (not team_id or backup["team_id"] != team_id))
        ):
            raise HTTPException(409, "请先恢复最近一次重赛，再恢复更早的成绩")
        backups = con.execute(
            "SELECT * FROM replay_backups WHERE batch_id=? AND restored_at IS NULL ORDER BY group_no,team_id",
            (backup["batch_id"],),
        ).fetchall()
        completed = all(item["completed_at"] is not None for item in backups)
        if (
            completed
            and scope == "group"
            and backup["prior_status"] == "running"
            and backup["prior_group_no"] == group_no
        ):
            raise HTTPException(409, "该组原比赛未完成，重赛结束后不能恢复未完成的成绩")
        for item in backups:
            teams = [int(item["team_id"])] if item["team_id"] is not None else group_team_ids(con, phase, item["group_no"])
            if not teams:
                continue
            for target_team_id in teams:
                con.execute(
                    """UPDATE score_entries SET valid=0 WHERE phase=? AND group_no=? AND attempt_no=?
                       AND team_id=?""",
                    (phase, item["group_no"], item["to_attempt"], target_team_id),
                )
                con.execute(
                    """UPDATE judge_scores SET valid=0 WHERE phase=5 AND team_id=? AND attempt_no=?""",
                    (target_team_id, item["to_attempt"]),
                )
                con.execute(
                    """UPDATE score_entries SET valid=1 WHERE phase=? AND group_no=? AND attempt_no=?
                       AND team_id=?""",
                    (phase, item["group_no"], item["from_attempt"], target_team_id),
                )
                con.execute(
                    """UPDATE judge_scores SET valid=1 WHERE phase=5 AND team_id=? AND attempt_no=?""",
                    (target_team_id, item["from_attempt"]),
                )
            if phase in (2, 3, 4):
                marks = ",".join("?" for _ in teams)
                con.execute(
                    f"""UPDATE question_assignments SET valid=0 WHERE phase=? AND group_no=?
                        AND attempt_no=? AND team_id IN ({marks})""",
                    [phase, item["group_no"], item["to_attempt"], *teams],
                )
                con.execute(
                    f"""UPDATE question_assignments SET valid=1 WHERE phase=? AND group_no=?
                        AND attempt_no=? AND team_id IN ({marks})""",
                    [phase, item["group_no"], item["from_attempt"], *teams],
                )
            con.execute("UPDATE replay_backups SET restored_at=? WHERE id=?", (int(time.time()), item["id"]))
        restored_status = state["status"]
        if scope == "phase" or not completed:
            restored_status = backup["prior_status"]
            con.execute(
                """UPDATE event_state SET group_no=?,attempt_no=?,status=?,current_question_no=?,
                   countdown_end_ms=NULL,buzz_winner_team_id=?,buzz_winner_player_id=? WHERE id=1""",
                (backup["prior_group_no"], backup["prior_attempt_no"], restored_status,
                 backup["prior_current_question_no"], backup["prior_buzz_winner_team_id"],
                 backup["prior_buzz_winner_player_id"]),
            )
        elif backup["prior_status"] == "settled" and state["status"] == "pending_settlement":
            restored_status = "settled"
            con.execute("UPDATE event_state SET status='settled' WHERE id=1")
        if (
            completed and scope in ("group", "team") and state["group_no"] == backup["group_no"]
            and state["attempt_no"] == backup["to_attempt"]
        ):
            con.execute("UPDATE event_state SET attempt_no=? WHERE id=1", (backup["from_attempt"],))
        if restored_status == "settled":
            # An earlier settlement may now describe replay results, not the restored scores.
            if state["status"] == "settled" or phase in (4, 5):
                settle_phase(con, phase)
        elif phase == 4:
            con.execute("UPDATE teams SET stage1_points=NULL")
        elif phase == 5:
            con.execute("UPDATE teams SET stage2_points=NULL,final_total=NULL")
        log_action(con, user["id"], "恢復重賽前成績", f"phase={phase}; scope={scope}; batch={backup['batch_id']}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.get("/api/questions/current")
def current_questions(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    with closing(connect()) as con:
        state = read_state(con)
        if user["role"] == "player_test" and not user.get("team_id"):
            return {"questions": [], "current_question_no": state["current_question_no"]}
        team_id = user["team_id"] if user["role"] in ("player", "player_test") else None
        query = """SELECT DISTINCT q.id,q.phase,q.prompt,q.answer,q.options,q.tier,a.slot_no
                   FROM question_assignments a JOIN questions q ON q.id=a.question_id
                   WHERE a.phase=? AND a.group_no=? AND a.attempt_no=? AND a.valid=1"""
        params: list[Any] = [state["current_phase"], state["group_no"], state["attempt_no"]]
        if team_id:
            query += " AND a.team_id=?"
            params.append(team_id)
        replay = active_replay_for_group(con, state["current_phase"], state["group_no"])
        if replay and replay["scope"] == "team" and replay["team_id"] is not None:
            query += " AND a.team_id=?"
            params.append(replay["team_id"])
        if state["current_phase"] in (2, 4):
            query += " AND a.slot_no=?"
            params.append(state["current_question_no"])
        query += " ORDER BY a.slot_no"
        rows = [dict(r) for r in con.execute(query, params)]
        for row in rows:
            row["options"] = json.loads(row["options"] or "[]")
        if user["role"] not in ("developer", "referee"):
            for row in rows:
                row.pop("answer", None)
        return {"questions": rows, "current_question_no": state["current_question_no"]}


@app.post("/api/questions/select-tier")
async def select_tier(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = player_context(user_from_header(authorization))
    tier = int(payload.get("tier", 0))
    if tier not in (10, 20, 30):
        raise HTTPException(400, "请选择10、20或30分档")
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != 3 or state["status"] != "running":
            raise HTTPException(409, "当前不在第三环节选题")
        membership = con.execute(
            "SELECT group_no FROM phase_participants WHERE phase=3 AND team_id=?",
            (user["team_id"],),
        ).fetchone()
        if not membership or membership["group_no"] != state["group_no"]:
            raise HTTPException(403, "本队不在当前上场组")
        replay = active_replay_for_group(con, 3, state["group_no"])
        if replay and replay["scope"] == "team" and user["team_id"] != replay["team_id"]:
            raise HTTPException(403, "当前仅允许重赛队伍选题")
        if not replay and user["team_id"] in completed_team_replays_for_group(con, 3, state["group_no"]):
            raise HTTPException(409, "本队已完成单队重赛，等待裁判推进")
        attempt = state["attempt_no"]
        assigned = con.execute(
            """SELECT 1 FROM question_assignments WHERE phase=3 AND group_no=? AND team_id=?
               AND attempt_no=? AND valid=1 LIMIT 1""",
            (state["group_no"], user["team_id"], attempt),
        ).fetchone()
        if assigned:
            raise HTTPException(409, "本队已经选择档位并抽取题目")
        used = {
            row["question_id"] for row in con.execute(
                "SELECT question_id FROM question_assignments WHERE team_id=?",
                (user["team_id"],),
            )
        }
        candidates = con.execute(
            "SELECT id FROM questions WHERE phase IN (0,3) AND tier=? AND enabled=1 ORDER BY RANDOM()",
            (tier,),
        ).fetchall()
        question_id = next((row["id"] for row in candidates if row["id"] not in used), None)
        if not question_id:
            raise HTTPException(409, f"{tier}分档没有该队伍未做过的题")
        con.execute(
            """INSERT INTO question_assignments(phase,group_no,attempt_no,team_id,slot_no,question_id)
               VALUES(3,?,?,?,1,?)""",
            (state["group_no"], attempt, user["team_id"], question_id),
        )
        log_action(con, user["id"], "选手选择风险档位", f"team_id={user['team_id']}; tier={tier}")
        question = con.execute(
            "SELECT id,prompt,options,tier FROM questions WHERE id=?", (question_id,)
        ).fetchone()
        con.commit()
    await broadcast_state()
    question_data = dict(question)
    question_data["options"] = json.loads(question_data["options"] or "[]")
    return {"ok": True, "question": question_data}


@app.post("/api/buzzer/start")
async def start_buzzer(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    seconds = max(1, min(20, int(payload.get("seconds", 3))))
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != 2 or state["status"] != "running":
            raise HTTPException(409, "当前不在第二环节抢答")
        if state["buzz_winner_team_id"]:
            raise HTTPException(409, "本题已有队伍抢到答题机会")
        if state["countdown_end_ms"] and state["countdown_end_ms"] > int(time.time() * 1000):
            raise HTTPException(409, "本题倒计时尚未结束")
        if state["current_question_no"] > 10:
            raise HTTPException(409, "本组10道抢答题已完成")
        question_ready = con.execute(
            """SELECT 1 FROM question_assignments WHERE phase=2 AND group_no=?
               AND attempt_no=? AND slot_no=? AND valid=1 LIMIT 1""",
            (state["group_no"], state["attempt_no"], state["current_question_no"]),
        ).fetchone()
        if not question_ready:
            raise HTTPException(409, "当前抢答题尚未抽取")
        deadline = int(time.time() * 1000) + seconds * 1000
        con.execute(
            "UPDATE event_state SET countdown_end_ms=?,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL WHERE id=1", (deadline,)
        )
        con.commit()
    await broadcast_state()
    return {"ok": True, "countdown_end_ms": deadline}


@app.post("/api/buzzer/press")
async def buzz(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = player_context(user_from_header(authorization))
    async with BUZZ_LOCK:  # ponytail: single-process lock; use shared coordination if deploying multiple workers.
        with closing(connect()) as con:
            state = read_state(con)
            if state["current_phase"] != 2 or state["status"] != "running" or not state["countdown_end_ms"]:
                raise HTTPException(409, "当前没有开放抢答")
            if int(time.time() * 1000) < state["countdown_end_ms"]:
                return {"accepted": False, "reason": "too_early", "message": "倒计时结束前抢答无效"}
            if state["buzz_winner_team_id"]:
                return {"accepted": False, "reason": "already_won", "message": "已有队伍抢到答题机会"}
            allowed = con.execute(
                "SELECT 1 FROM phase_participants WHERE phase=2 AND team_id=? AND group_no=?",
                (user["team_id"], state["group_no"]),
            ).fetchone()
            if not allowed:
                return {"accepted": False, "reason": "not_active_group", "message": "本组之外的队伍不能抢答"}
            replay = active_replay_for_group(con, 2, state["group_no"])
            if replay and replay["scope"] == "team" and user["team_id"] != replay["team_id"]:
                return {"accepted": False, "reason": "team_replay_only", "message": "当前仅限指定队伍重赛"}
            if not replay and user["team_id"] in completed_team_replays_for_group(con, 2, state["group_no"]):
                return {"accepted": False, "reason": "team_replay_complete", "message": "本队已完成单队重赛"}
            con.execute(
                "UPDATE event_state SET buzz_winner_team_id=?,buzz_winner_player_id=? WHERE id=1",
                (user["team_id"], user["player_id"]),
            )
            log_action(con, user["id"], "选手抢答成功", f"team_id={user['team_id']}")
            con.commit()
    await broadcast_state()
    return {"accepted": True, "team_id": user["team_id"], "message": "抢答成功"}


@app.post("/api/buzzer/result")
async def buzzer_result(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    correct = bool(payload.get("correct"))
    with closing(connect()) as con:
        state = read_state(con)
        team_id = state["buzz_winner_team_id"]
        if state["current_phase"] != 2 or state["status"] != "running" or not team_id:
            raise HTTPException(409, "当前没有待判定的抢答")
        points = 10 if correct else -10
        con.execute(
            """INSERT INTO score_entries(phase,team_id,group_no,attempt_no,value,kind,note,created_by,created_at)
               VALUES(2,?,?,?,?,?,?,?,?)""",
            (team_id, state["group_no"], state["attempt_no"], points, "answer", "抢答正确" if correct else "抢答错误", user["id"], int(time.time())),
        )
        con.execute(
            """UPDATE event_state SET buzz_winner_team_id=NULL,buzz_winner_player_id=NULL,countdown_end_ms=NULL,
               current_question_no=current_question_no+1 WHERE id=1"""
        )
        log_action(con, user["id"], "判定抢答", f"team_id={team_id}; points={points}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/buzzer/skip")
async def skip_buzzer_question(authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != 2 or state["status"] != "running":
            raise HTTPException(409, "当前不在第二环节抢答")
        if state["buzz_winner_team_id"]:
            raise HTTPException(409, "已有队伍抢到答题机会，请先判定回答")
        if state["countdown_end_ms"] and state["countdown_end_ms"] > int(time.time() * 1000):
            raise HTTPException(409, "本题倒计时尚未结束")
        if state["current_question_no"] > 10:
            raise HTTPException(409, "本组10道抢答题已完成")
        con.execute(
            """UPDATE event_state SET current_question_no=current_question_no+1,
               countdown_end_ms=NULL,buzz_winner_team_id=NULL,buzz_winner_player_id=NULL WHERE id=1"""
        )
        log_action(con, user["id"], "无人抢答，跳过本题", f"group={state['group_no']}; q={state['current_question_no']}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


def judge_scoring_is_open(con: sqlite3.Connection, team_id: int, attempt_no: int) -> bool:
    return con.execute(
        "SELECT 1 FROM judge_scoring_windows WHERE team_id=? AND attempt_no=?",
        (team_id, attempt_no),
    ).fetchone() is not None


@app.post("/api/judge/open")
async def open_judge_scoring(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, bool]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee")
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != 5 or state["status"] != "running":
            raise HTTPException(409, "请先开始第五环节")
        team_id = payload.get("team_id")
        attempt_no = state["attempt_no"]
        if payload.get("attempt_no") != attempt_no or team_id not in group_team_ids(con, 5, state["group_no"]):
            raise HTTPException(409, "上场队伍已变化，请刷新后重新操作")
        cursor = con.execute(
            "INSERT OR IGNORE INTO judge_scoring_windows(team_id,attempt_no) VALUES(?,?)",
            (team_id, attempt_no),
        )
        if cursor.rowcount:
            log_action(con, user["id"], "开放评委评分", f"team_id={team_id}; attempt={attempt_no}")
        con.commit()
    await broadcast_state()
    return {"ok": True}


@app.post("/api/judge/score")
async def judge_score(payload: dict[str, Any], authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "judge")
    team_id = payload.get("team_id")
    try:
        values = [float(payload[k]) for k in ("professional", "standard", "communication", "stage_presence")]
    except (TypeError, ValueError, KeyError):
        raise HTTPException(400, "请填写全部四项评分")
    if any(not math.isfinite(value) or value < 0 or value > 100 for value in values):
        raise HTTPException(400, "四项评分均须在0到100之间")
    confirmed = payload.get("confirm") is True
    with closing(connect()) as con:
        state = read_state(con)
        if state["current_phase"] != 5 or state["status"] != "running":
            raise HTTPException(409, "第五环节尚未开放评委评分")
        if team_id not in group_team_ids(con, 5, state["group_no"]):
            raise HTTPException(400, "当前不是该队伍的评分时段")
        if payload.get("attempt_no") != state["attempt_no"]:
            raise HTTPException(409, "评分轮次已变化，请刷新后重新操作")
        if not judge_scoring_is_open(con, team_id, state["attempt_no"]):
            raise HTTPException(409, "等待裁判确认答题结束并开放评分")
        existing = con.execute(
            """SELECT confirmed FROM judge_scores WHERE phase=5 AND team_id=? AND judge_user_id=?
               AND attempt_no=? AND valid=1""",
            (team_id, user["id"], state["attempt_no"]),
        ).fetchone()
        if existing and existing["confirmed"]:
            raise HTTPException(409, "你已确认本队评分；需要重赛才能重新提交")
        if confirmed and con.execute(
            """SELECT COUNT(*) FROM judge_scores WHERE phase=5 AND team_id=? AND attempt_no=?
               AND valid=1 AND confirmed=1""",
            (team_id, state["attempt_no"]),
        ).fetchone()[0] >= 30:
            raise HTTPException(409, "该队已收齐30份评分")
        weighted = round(sum(value * weight for value, weight in zip(values, WEIGHTS)), 2)
        con.execute(
            """INSERT INTO judge_scores(phase,team_id,judge_user_id,attempt_no,professional,standard,
               communication,stage_presence,weighted,confirmed,updated_at)
               VALUES(5,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(team_id,judge_user_id,attempt_no) DO UPDATE SET
               professional=excluded.professional,standard=excluded.standard,
               communication=excluded.communication,stage_presence=excluded.stage_presence,
               weighted=excluded.weighted,confirmed=excluded.confirmed,valid=1,updated_at=excluded.updated_at""",
            (team_id, user["id"], state["attempt_no"], *values, weighted, int(confirmed), int(time.time())),
        )
        log_action(con, user["id"], "提交第五环节评委评分", f"team_id={team_id}; weighted={weighted}; confirmed={confirmed}")
        con.commit()
    await broadcast_state()
    return {"ok": True, "weighted": weighted, "confirmed": confirmed}


@app.get("/api/judge/progress")
def judge_progress(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    user = user_from_header(authorization)
    require_role(user, "developer", "referee", "judge")
    with closing(connect()) as con:
        rows = con.execute(
            """SELECT t.id AS team_id,t.team_no,t.name,
               COUNT(CASE WHEN j.confirmed=1 AND j.valid=1 THEN 1 END) AS confirmed
               FROM teams t LEFT JOIN judge_scores j ON j.team_id=t.id AND j.phase=5
               WHERE EXISTS(SELECT 1 FROM phase_participants p WHERE p.phase=5 AND p.team_id=t.id)
               GROUP BY t.id ORDER BY t.team_no"""
        ).fetchall()
        return {"teams": [dict(row) for row in rows]}


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    try:
        packet = await ws.receive_json()
        user = user_from_header("Bearer " + str(packet.get("token", "")))
        SOCKETS.add(ws)
        await ws.send_json({"type": "state", "payload": dashboard_payload(user)})
        while True:
            packet = await ws.receive_json()
            if packet.get("type") == "ping":
                await ws.send_json({"type": "pong", "at": int(time.time() * 1000)})
    except (WebSocketDisconnect, HTTPException, ValueError):
        pass
    finally:
        SOCKETS.discard(ws)
        try:
            await ws.close()
        except Exception:
            pass


async def broadcast_state() -> None:
    stale = []
    for ws in list(SOCKETS):
        try:
            await ws.send_json({"type": "refresh"})
        except Exception:
            stale.append(ws)
    for ws in stale:
        SOCKETS.discard(ws)
