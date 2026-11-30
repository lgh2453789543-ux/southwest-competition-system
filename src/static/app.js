const SESSION_KEY = "southwest-competition-session";
const DEMO_PASSWORD = "demo123!";
const ROLE_LABELS = {
  developer: "开发者",
  referee: "裁判",
  player: "选手",
  player_test: "选手测试账号",
  judge: "评委",
  projection: "投屏"
};
const MENU_ITEMS = [
  { id: "overview", label: "赛事总控台", icon: "总" },
  { id: "schedule", label: "赛程与分组", icon: "程" },
  { id: "scores", label: "成绩与晋级", icon: "分" },
  { id: "teams", label: "队伍与选手", icon: "队" },
  { id: "questions", label: "题库与重赛", icon: "题" },
  { id: "judges", label: "评委评分监控", icon: "评" },
  { id: "projection", label: "投屏预览", icon: "屏" }
];
const PHASE_NAMES = [
  "第一环节",
  "第二环节",
  "第三环节",
  "第四环节",
  "第五环节"
];
let token = sessionStorage.getItem(SESSION_KEY) || "";
let currentUser = null;
let currentState = null;
let currentMenu = "overview";
let socket = null;
let toastTimer = null;
let serverTimeOffsetMs = 0;
let selectedQuestionTier = 10;

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
  });
}

function statusText(status) {
  return {
    not_started: "待开始",
    running: "进行中",
    pending_settlement: "待裁判结算",
    settled: "已结算"
  }[status] || status;
}

function scoreText(value) {
  return value == null ? "—" : Number(value).toFixed(2).replace(/\.00$/, "");
}

async function readCsvFileText(file) {
  const bytes = await file.arrayBuffer();
  for (const encoding of ["utf-8", "gb18030"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch (error) {
      // Try the next supported CSV encoding.
    }
  }
  throw new Error("无法识别CSV编码，请使用UTF-8或GBK格式保存后重试");
}

async function api(path, options) {
  const init = options || {};
  const headers = new Headers(init.headers || {});
  if (token) headers.set("Authorization", "Bearer " + token);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, Object.assign({}, init, { headers: headers }));
  let payload = {};
  try { payload = await response.json(); } catch (error) { payload = {}; }
  if (!response.ok) {
    if (response.status === 401 && token) clearCurrentSession();
    throw new Error(payload.detail || "请求失败，请稍后重试");
  }
  return payload;
}

function showToast(message, kind) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.className = "toast visible" + (kind ? " " + kind : "");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(function () { toast.className = "toast"; }, 3200);
}

function showLogin() {
  document.getElementById("login-view").hidden = false;
  document.getElementById("console-view").hidden = true;
  document.getElementById("login-error").textContent = "";
}

function showConsole() {
  document.getElementById("login-view").hidden = true;
  document.getElementById("console-view").hidden = false;
  const user = currentUser || {};
  document.getElementById("user-name").textContent = user.username || "赛事账号";
  document.getElementById("user-role").textContent = ROLE_LABELS[user.role] || "账号";
  document.getElementById("top-user-role").textContent = ROLE_LABELS[user.role] || "账号";
  document.getElementById("user-avatar").textContent = (ROLE_LABELS[user.role] || "账").slice(0, 1);
  const shell = document.getElementById("console-view");
  shell.classList.toggle("projection-mode", user.role === "projection");
  shell.classList.toggle("player-mode", user.role === "player" || user.role === "player_test");
  shell.classList.toggle("player-test-mode", user.role === "player_test");
  shell.classList.toggle("judge-mode", user.role === "judge");
  document.getElementById("player-test-switcher").hidden = user.role !== "player_test";
  renderMenu();
}

async function login(username, password) {
  const result = await api("/api/login", {
    method: "POST",
    body: JSON.stringify({ username: username, password: password })
  });
  token = result.token;
  currentUser = result.user;
  sessionStorage.setItem(SESSION_KEY, token);
  currentMenu = "overview";
  showConsole();
  if (currentUser.role === "player_test") {
    try {
      await loadPlayerTestRoster();
    } catch (error) {
      clearCurrentSession();
      throw error;
    }
  }
  await refreshState();
  connectSocket();
}

function clearCurrentSession() {
  if (socket) {
    socket.close();
    socket = null;
  }
  token = "";
  currentUser = null;
  currentState = null;
  sessionStorage.removeItem(SESSION_KEY);
  showLogin();
}

async function logout() {
  try { await api("/api/logout", { method: "POST" }); } catch (error) {}
  clearCurrentSession();
}

function connectSocket() {
  if (!token || socket) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(protocol + "//" + location.host + "/ws");
  socket.addEventListener("open", function () {
    socket.send(JSON.stringify({ token: token }));
    updateSyncStatus(true);
  });
  socket.addEventListener("message", function (event) {
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.type === "refresh") refreshState();
    if (message.type === "state") {
      currentState = message.payload;
      if (currentUser && currentUser.role === "player_test" && currentState.user) {
        currentUser = currentState.user;
        const testPlayer = document.getElementById("player-test-player");
        if (testPlayer) testPlayer.value = currentUser.selected_player_id ? String(currentUser.selected_player_id) : "";
      }
      serverTimeOffsetMs = Number(currentState.server_time_ms || Date.now()) - Date.now();
      renderCurrentPage();
      loadCurrentQuestions();
    }
  });
  socket.addEventListener("close", function () {
    socket = null;
    updateSyncStatus(false);
    if (token) window.setTimeout(connectSocket, 1800);
  });
  socket.addEventListener("error", function () {
    updateSyncStatus(false);
  });
}

function updateSyncStatus(connected) {
  const status = document.getElementById("sync-status");
  status.classList.toggle("offline", !connected);
  status.lastChild.textContent = connected ? "实时同步" : "重新连接中";
}

async function loadPlayerTestRoster() {
  const result = await api("/api/player-test/roster");
  const select = document.getElementById("player-test-player");
  const count = document.getElementById("player-test-count");
  select.replaceChildren(new Option("选择测试选手", ""));
  let currentGroup = null;
  let currentTeamId = null;
  result.players.forEach(function (player) {
    if (Number(player.team_id) !== currentTeamId) {
      currentTeamId = Number(player.team_id);
      currentGroup = document.createElement("optgroup");
      currentGroup.label = "队伍" + String(player.team_no).padStart(2, "0") + " · " + player.team_name;
      select.appendChild(currentGroup);
    }
    const option = document.createElement("option");
    option.value = String(player.id);
    option.textContent = "成员" + player.member_no + " · " + player.name +
      (player.player_username ? "（" + player.player_username + "）" : "") +
      (player.enabled ? "" : " · 已停用");
    option.disabled = !player.enabled;
    currentGroup.appendChild(option);
  });
  count.textContent = result.total + " 个已录入账号";
  select.value = currentUser && currentUser.selected_player_id ? String(currentUser.selected_player_id) : "";
}

async function refreshState() {
  if (!token) return;
  try {
    const requestStartedAt = Date.now();
    currentState = await api("/api/state");
    if (currentUser.role === "player_test" && currentState.user) {
      currentUser = currentState.user;
      document.getElementById("player-test-player").value = currentUser.selected_player_id ? String(currentUser.selected_player_id) : "";
    }
    const requestFinishedAt = Date.now();
    serverTimeOffsetMs = Number(currentState.server_time_ms || requestFinishedAt) - (requestStartedAt + requestFinishedAt) / 2;
    renderCurrentPage();
    loadCurrentQuestions();
  } catch (error) {
    showToast(error.message, "error");
  }
}

function renderMenu() {
  const menu = document.getElementById("menu");
  if (!currentUser || !["developer", "referee"].includes(currentUser.role)) {
    menu.innerHTML = "";
    return;
  }
  let html = '<p class="menu-label">赛事运行</p>';
  MENU_ITEMS.slice(0, 3).forEach(function (item) {
    html += menuButton(item);
  });
  html += '<p class="menu-label">赛事资料与现场</p>';
  MENU_ITEMS.slice(3).forEach(function (item) {
    html += menuButton(item);
  });
  if (currentUser.role === "developer") {
    html += '<p class="menu-label">系统管理</p>';
    html += menuButton({ id: "system", label: "账号与运行说明", icon: "管" });
  }
  menu.innerHTML = html;
  menu.querySelectorAll("[data-menu]").forEach(function (button) {
    button.addEventListener("click", function () {
      currentMenu = button.dataset.menu;
      renderMenu();
      renderCurrentPage();
      loadCurrentQuestions();
      document.getElementById("main-content").focus();
    });
  });
}

function menuButton(item) {
  return '<button class="menu-item ' + (currentMenu === item.id ? "active" : "") + '" type="button" data-menu="' +
    escapeHtml(item.id) + '"><span class="menu-icon" aria-hidden="true">' + escapeHtml(item.icon) +
    '</span><span>' + escapeHtml(item.label) + "</span></button>";
}

function renderCurrentPage() {
  if (!currentState || !currentUser) return;
  const titleMap = {
    overview: "赛事总控台",
    schedule: "赛程与分组",
    scores: "成绩与晋级",
    teams: "队伍与选手",
    questions: "题库与重赛",
    judges: "评委评分监控",
    projection: "投屏预览",
    system: "账号与运行说明"
  };
  document.getElementById("page-title").textContent = titleMap[currentMenu] || "赛事总控台";
  if (currentUser.role === "player" || currentUser.role === "player_test") return renderPlayer();
  if (currentUser.role === "judge") return renderJudge();
  if (currentUser.role === "projection" || currentMenu === "projection") return renderProjection();
  if (currentMenu === "schedule") return renderSchedule();
  if (currentMenu === "scores") return renderScores();
  if (currentMenu === "teams") return renderTeams();
  if (currentMenu === "questions") return renderQuestions();
  if (currentMenu === "judges") return renderJudges();
  if (currentMenu === "system") return renderSystem();
  renderOverview();
}

function phaseStrip(state) {
  let html = '<div class="phase-strip" aria-label="五个比赛环节">';
  PHASE_NAMES.forEach(function (name, index) {
    const phaseNo = index + 1;
    let className = "phase-step";
    if (phaseNo === state.current_phase) className += " current";
    else if (phaseNo < state.current_phase) className += " complete";
    html += '<div class="' + className + '"><span class="phase-number">' + phaseNo +
      '</span><span><strong>' + name + '</strong><small>' +
      (phaseNo === state.current_phase ? "当前环节" : phaseNo < state.current_phase ? "已完成或已结算" : "等待推进") +
      "</small></span></div>";
  });
  return html + "</div>";
}

function pageHeading(title, subtitle, actions) {
  return '<div class="page-heading"><div><h1>' + title + '</h1><p>' + subtitle +
    '</p></div><div class="heading-actions">' + (actions || "") + "</div></div>";
}

function statusBanner(state) {
  let className = "status-banner";
  if (state.status === "running") className += " running";
  if (state.status === "pending_settlement") className += " pending";
  let detail = "裁判确认结算后，才能进入下一环节。";
  if (state.status === "running") detail = "当前环节正在进行，选手端和投屏端会同步刷新。";
  if (state.status === "pending_settlement") detail = "核对成绩后由裁判确认；确认前不能开始下一环节。";
  if (state.status === "settled") detail = state.current_phase === 5
    ? "比赛已结算，按两阶段总分公布最终排名。"
    : "本环节已由裁判确认结算，可以推进到下一环节。";
  return '<div class="' + className + '"><div class="status-copy"><span class="status-indicator"></span><span><strong>' +
    statusText(state.status) + " · " + currentState.phase_name + "</strong><small>" + detail +
    '</small></span></div><span class="status-tag">第 ' + state.current_phase + " / 5 环节</span></div>";
}

function statCard(label, value, note) {
  return '<article class="stat-card"><p>' + label + '</p><strong>' + value + '</strong><small>' + note + "</small></article>";
}

function teamRows(teams, phase) {
  if (!teams.length) return '<tr><td colspan="7" class="empty-state">当前环节尚无参赛队伍</td></tr>';
  return teams.map(function (team, index) {
    const members = team.players.map(function (player) { return escapeHtml(player.name); }).join("、");
    let current = phase === 1 ? team.phase1 : phase === 2 ? team.phase2 : phase === 3 ? team.phase3 :
      phase === 4 ? team.phase4 : team.judge_average;
    const qualificationTag = team.final_rank && team.final_rank <= 8 ? "active-tag" : "muted-tag";
    return '<tr><td class="rank-cell">' + (team.final_rank || index + 1) + '</td><td class="team-cell"><strong>' +
      escapeHtml(team.name) + (team.qualification_status ? ' <span class="' + qualificationTag + '">' + escapeHtml(team.qualification_status) + "</span>" : "") +
      '</strong><small>' + members + '</small></td><td>' +
      scoreText(current) + '</td><td>' + scoreText(team.prelim_total) + '</td><td>' +
      scoreText(team.stage1_points) + '</td><td>' + scoreText(team.stage2_points) +
      '</td><td class="score-cell score-total">' + scoreText(team.final_total) + "</td></tr>";
  }).join("");
}

function scoreTable(teams, phase, showHeader) {
  const header = showHeader === false ? "" :
    '<thead><tr><th>排名</th><th>队伍 / 选手</th><th>本环节</th><th>前三环节累计</th><th>第一阶段分</th><th>第二阶段分</th><th>比赛总分</th></tr></thead>';
  return '<div class="table-wrap"><table>' + header + '<tbody>' + teamRows(teams, phase) + "</tbody></table></div>";
}

function bindCompetitionReset() {
  const resetButton = document.getElementById("competition-reset");
  if (!resetButton) return;
  resetButton.addEventListener("click", async function () {
    if (!window.confirm("完全重置将清空所有环节进度、比赛成绩、分组、答题、评委评分和重赛记录；队伍名单、账号和题库会保留。确定继续吗？")) return;
    if (window.prompt("为避免误触，请输入：完全重置比赛") !== "完全重置比赛") return;
    resetButton.disabled = true;
    try {
      await api("/api/competition/reset", { method: "POST" });
      await refreshState();
      showToast("比赛已完全重置到第一环节", "success");
    } catch (error) {
      resetButton.disabled = false;
      showToast(error.message, "error");
    }
  });
}

function renderOverview() {
  const data = currentState;
  const state = data.state;
  const isManager = ["developer", "referee"].includes(currentUser.role);
  const resetControl = currentUser.role === "developer"
    ? '<button id="competition-reset" class="button button-danger" type="button" title="清除比赛数据并从第一环节重新开始">完全重置比赛</button>'
    : "";
  const controls = isManager ? phaseControls(state) + resetControl : "";
  const teams = data.teams;
  let html = pageHeading("赛事总控台", "查看当前赛程、环节状态和参赛队伍成绩。", controls);
  html += phaseStrip(state) + statusBanner(state);
  html += '<section class="stat-grid">' +
    statCard("当前参赛队伍", String(data.total_teams), "仅显示仍在当前环节参赛的队伍") +
    statCard("当前环节", String(state.current_phase).padStart(2, "0") + " / 05", data.phase_name) +
    statCard("当前分组", state.group_no + " / " + state.group_count, "按批次推进") +
    statCard("赛事阶段分", state.current_phase <= 4 ? "第一阶段" : "第二阶段", "结算后按排名赋阶段分") +
    "</section>";
  html += '<div class="content-grid"><section class="card"><div class="card-header"><div><h2>当前仍在比赛的队伍</h2><p>淘汰队伍不会出现在后续环节榜单</p></div><span class="active-tag">实时积分</span></div>' +
    scoreTable(teams, state.current_phase) + "</section>";
  html += '<aside class="ops-stack">' + renderQuickOperations(state) + "</aside></div>";
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
  bindCompetitionReset();
}

function phaseControls(state) {
  let buttons = "";
  if (state.status === "not_started") buttons += '<button class="button button-primary" data-action="start">开始本环节</button>';
  if (state.status === "running") {
    if (state.current_phase === 5) {
      if (!currentState.judge_scoring_open && currentState.active_team) {
        buttons += '<button class="button button-primary" data-action="judge-open">答题结束，开放评分</button>';
      }
      const ready = currentState.judge_confirmed_count === 30;
      const nextLabel = currentState.active_replay?.scope === "team" ? "完成队伍重赛"
        : state.group_no === state.group_count ? "本队评分完成" : "本队评分完成 / 下一队";
      buttons += '<button class="button button-secondary" data-action="complete-group"' + (ready ? "" : " disabled") + ">" + nextLabel + "</button>";
    } else {
      const label = currentState.active_replay?.scope === "team" ? "完成队伍重赛"
        : state.current_phase === 1 ? "完成录分" : "本组完成 / 下一组";
      buttons += '<button class="button button-secondary" data-action="complete-group">' + label + "</button>";
    }
  }
  if (state.status === "pending_settlement") buttons += '<button class="button button-amber" data-action="settle">确认结算</button>';
  if (state.current_phase <= 4) {
    const eliminationReady = state.status === "settled" && !currentState.elimination_announced;
    const eliminationLabel = currentState.elimination_announced ? "已标记淘汰" : "淘汰队伍";
    buttons += '<button class="button button-secondary" data-action="eliminate"' +
      (eliminationReady ? "" : " disabled") + ">" + eliminationLabel + "</button>";
    const advanceReady = state.status === "settled" && currentState.elimination_announced;
    buttons += '<button class="button button-primary" data-action="advance"' +
      (advanceReady ? "" : " disabled") + ">开始下一环节</button>";
  }
  return buttons;
}

function renderQuickOperations(state) {
  const operationTitle = currentUser.role === "developer" ? "开发者与裁判操作" : "裁判操作";
  let html = '<section class="card"><div class="card-header"><div><h2>' + operationTitle + '</h2><p>关键动作会记录操作人和时间</p></div></div><div class="card-body"><div class="ops-stack">';
  if (state.current_phase === 2 && state.status === "running") {
    html += '<div class="operation-box"><h3>抢答控制 · 第 ' + state.current_question_no + ' / 10 题</h3><p>倒计时结束前点击无效；同组仅第一位选手获得答题机会。</p><div id="active-question" class="question-display"></div><div class="toolbar"><button class="button button-primary" data-action="buzzer-start">开始3秒倒计时</button><span id="countdown" class="status-tag"></span></div>';
    if (state.buzz_winner_team_id) html += '<p class="success-box">抢答成功：' + escapeHtml(currentState.buzz_winner ? currentState.buzz_winner.team_name : "队伍") + " · " + escapeHtml(currentState.buzz_winner ? currentState.buzz_winner.player_name : "选手") + '。裁判判定后直接计入队伍总分。</p><div class="toolbar"><button class="button button-secondary" data-action="buzz-correct">回答正确 +10</button><button class="button button-danger" data-action="buzz-wrong">回答错误 −10</button></div>';
    else html += '<div class="toolbar"><button class="button button-quiet button-small" data-action="buzzer-skip"' +
      (state.countdown_end_ms && state.countdown_end_ms > Date.now() + serverTimeOffsetMs ? " disabled" : "") + '>无人抢答，跳过本题</button></div>';
    html += "</div>";
  }
  if (state.current_phase === 1 && ["running", "pending_settlement", "settled"].includes(state.status)) {
    html += '<div class="operation-box"><h3>录入第一环节个人分</h3>' +
      '<p id="phase1-progress-label" role="status">正在读取录分进度…</p>' +
      '<div class="progress-track"><div id="phase1-progress" class="progress-fill" style="width:0"></div></div>' +
      '<p class="section-spaced">可逐个录入或批量导入慢养站成绩；重复录入会覆盖对应选手个人分，队伍分按三人平均计算。</p>' +
      '<form id="phase1-form" class="inline-form">' +
      '<div class="field full"><label for="player-select">按队伍和成员序号选择选手</label><select id="player-select" class="select" required></select></div>' +
      '<div class="field"><label for="player-score">个人得分 / 100</label><input id="player-score" class="input" type="number" min="0" max="100" step="0.01" required></div>' +
      '<button class="button button-primary" type="submit" disabled>保存成绩</button></form>' +
      '<form id="phase1-import-form" class="inline-form section-spaced">' +
      '<div class="field full"><label for="phase1-file">批量导入成绩 CSV</label>' +
      '<input id="phase1-file" class="input" type="file" accept=".csv,text/csv" required></div>' +
      '<button id="phase1-template" class="button button-quiet" type="button" disabled>下载成绩模板</button>' +
      '<button class="button button-secondary" type="submit">导入分数</button></form>' +
      '<p class="small-note section-spaced">保留队伍编号和成员序号，填写“个人得分”列。空白成绩跳过，填写的分数覆盖对应选手的已录成绩。</p></div>';
  }
  if (state.current_phase === 3 && state.status === "running") {
    html += '<div class="operation-box"><h3>第三环节计分</h3><p>答对加档位分，答错或未答均扣所选档位分，不阻塞后续队伍。</p><form id="phase3-form" class="inline-form"><div class="field"><label>队伍</label><select id="score-team" class="select" required></select></div><div class="field"><label>判定结果</label><select id="score-result" class="select"><option value="correct">正确</option><option value="wrong">错误</option><option value="unanswered">未作答</option></select></div><div class="field"><label>档位</label><select id="score-tier" class="select"><option value="10">10分</option><option value="20">20分</option><option value="30">30分</option></select></div><button class="button button-primary" type="submit">记录分数</button></form></div>';
  }
  if (state.current_phase === 4 && state.status === "running") {
    html += '<div class="operation-box"><h3>复活赛计分</h3><p>单独记录12题答对题数，前两名复活；分数不加入前三环节累计。</p><form id="phase4-form" class="inline-form"><div class="field"><label>队伍</label><select id="score-team" class="select" required></select></div><div class="field"><label>答对题数 / 12</label><input id="revival-score" class="input" type="number" min="0" max="12" step="1" required></div><button class="button button-primary" type="submit">记录分数</button></form></div>';
  }
  if (state.status === "running" && (state.current_phase === 3 || state.current_phase === 4)) {
    html += '<button id="focus-score-team" class="button button-quiet section-spaced" type="button">显示当前答题队伍到投屏</button>';
  }
  if (state.current_phase === 5 && state.status === "running" && currentState.active_team) {
    const team = currentState.active_team;
    const detail = currentState.judge_scoring_open
      ? currentState.judge_confirmed_count + " / 30 位评委已确认"
      : "队伍答题结束后，点击「答题结束，开放评分」。";
    html += '<div class="operation-box"><h3>当前上场 · ' + escapeHtml(team.name) + '</h3><p>' + detail + '</p></div>';
  }
  if (state.current_phase <= 5 && ["running", "pending_settlement", "settled"].includes(state.status)) {
    const adjustTitle = state.current_phase === 5 ? "修正第五环节评委平均分" : "修正当前环节分数";
    const adjustHint = state.current_phase === 5
      ? "对去掉6个最高分和6个最低分后的18人平均分作加减调整；原始评委评分保留。"
      : "使用正数加分、负数扣分；填写原因后会保留操作记录。";
    html += '<div class="operation-box"><h3>' + adjustTitle + '</h3><p>' + adjustHint + '</p><form id="adjust-form" class="inline-form"><div class="field"><label>队伍</label><select id="adjust-team" class="select" required></select></div><div class="field"><label>分数变化</label><input id="adjust-value" class="input" type="number" step="0.01" required placeholder="例如 +1 或 -1"></div><div class="field full"><label>修正原因</label><input id="adjust-note" class="input" maxlength="300" required></div><button class="button button-secondary" type="submit">保存修正</button></form></div>';
  }
  html += developerScoreOverrideBox(state);
  if (state.current_phase >= 2 && state.current_phase <= 5 && ["running", "pending_settlement", "settled"].includes(state.status)) {
    const groupOptions = Array.from({ length: state.group_no }, function (_, index) {
      const groupNo = index + 1;
      return '<option value="' + groupNo + '"' + (groupNo === state.group_no ? " selected" : "") + ">第 " + groupNo + " 组</option>";
    }).join("");
    const groupsByTeam = currentState.phase_team_groups || {};
    const eligibleTeams = currentState.teams.filter(function (team) {
      return Number(groupsByTeam[team.id]) <= state.group_no;
    });
    const activeIds = new Set(currentState.active_group_ids || []);
    const preferredTeamId = (eligibleTeams.find(function (team) { return activeIds.has(team.id); }) || eligibleTeams[0] || {}).id;
    const teamOptions = eligibleTeams.map(function (team) {
      const teamGroup = Number(groupsByTeam[team.id]);
      return '<option value="' + team.id + '"' + (team.id === preferredTeamId ? " selected" : "") + ">第 " +
        teamGroup + " 组 · " + escapeHtml(team.name) + "</option>";
    }).join("");
    html += '<div class="operation-box"><h3>重赛与恢复</h3><p>新题不会重复该队伍此前做过的题；原成绩保留，可恢复重赛前结果。</p><div class="field"><label for="replay-group">选择已上场组</label><select id="replay-group" class="select">' + groupOptions + '</select></div><div class="toolbar section-spaced"><button class="button button-danger button-small" data-action="replay-group">重赛所选组</button><button class="button button-danger button-small" data-action="replay-phase">重赛本环节</button></div><div class="field section-spaced"><label for="replay-team">选择队伍</label><select id="replay-team" class="select">' + teamOptions + '</select></div><div class="toolbar section-spaced"><button class="button button-danger button-small" data-action="replay-team"' + (eligibleTeams.length ? "" : " disabled") + '>重赛所选队伍</button></div><div class="toolbar section-spaced"><button class="button button-quiet button-small" data-action="restore-group">恢复所选组成绩</button><button class="button button-quiet button-small" data-action="restore-phase">恢复本环节成绩</button><button class="button button-quiet button-small" data-action="restore-team"' + (eligibleTeams.length ? "" : " disabled") + '>恢复所选队伍成绩</button></div></div>';
  }
  if (state.status === "settled" && state.current_phase < 5) {
    html += '<div class="operation-box"><h3>环节已结算</h3><p>下一环节尚未开始。进入下一环节前，投屏和选手端仍显示当前结算状态。</p></div>';
  }
  html += "</div></div></section>";
  return html;
}

function developerScoreOverrideBox(state) {
  if (currentUser.role !== "developer" || state.current_phase < 2 || state.current_phase > 5 ||
      !["running", "pending_settlement", "settled"].includes(state.status)) return "";
  const limits = {
    2: { min: -100, max: 100, step: 10, hint: "设置为-100到100之间的10分倍数；后续抢答判分会继续累计。" },
    3: { min: -30, max: 30, step: 10, hint: "直接设置本环节最终分，范围为-30到30的10分倍数；此后不能再录入本队的本题结果。" },
    4: { min: 0, max: 12, step: 1, hint: "直接设置本环节最终正确题数，范围为0到12题；此后不能再录入本队的答题数。" },
    5: { min: 0, max: 100, step: 0.01, hint: "直接设置第五环节最终分；原始评委打分保留，结算仍须30位评委确认。" }
  }[state.current_phase];
  const scoreKey = { 2: "phase2", 3: "phase3", 4: "phase4", 5: "judge_average" }[state.current_phase];
  const directRows = (currentState.teams || []).slice().sort(function (a, b) {
    return Number(a.team_no) - Number(b.team_no);
  }).map(function (team) {
    const score = team[scoreKey];
    return '<tr data-team-id="' + team.id + '"><td>队伍' + String(team.team_no).padStart(2, "0") +
      ' · ' + escapeHtml(team.name) + '</td><td>' + (score == null ? '未录入' : scoreText(score)) +
      '</td><td><input class="input" type="number" min="' + limits.min + '" max="' + limits.max +
      '" step="' + limits.step + '" data-override-target aria-label="队伍' + team.team_no + '设定后的环节分"></td>' +
      '<td><input class="input" type="text" maxlength="300" data-override-note aria-label="队伍' + team.team_no + '强制录入原因" placeholder="修正原因"></td></tr>';
  }).join("");
  return '<div class="operation-box"><h3>开发者强制录入 · 第' + state.current_phase + '环节</h3><p>' + limits.hint +
    '操作人、目标分数和原因都会记入操作记录。</p><form id="force-score-form" class="inline-form">' +
    '<div class="field"><label for="force-score-team">队伍</label><select id="force-score-team" class="select" required></select></div>' +
    '<div class="field"><label for="force-score-value">设定后的环节分</label><input id="force-score-value" class="input" type="number" min="' +
    limits.min + '" max="' + limits.max + '" step="' + limits.step + '" required></div>' +
    '<div class="field full"><label for="force-score-note">强制录入原因</label><input id="force-score-note" class="input" maxlength="300" required></div>' +
    '<button class="button button-danger" type="submit">强制录入成绩</button></form>' +
    '<details class="direct-score-correction"><summary>直接在页面修改队伍成绩</summary>' +
    '<p class="small-note">每队当前成绩已列出；目标分会替换该队本环节成绩。修正原因可选，留空时系统会记为“CSV批量成绩修正”。</p>' +
    '<form id="direct-score-override-form"><div class="table-wrap"><table class="direct-score-table"><thead><tr><th>队伍</th>' +
    '<th>当前成绩</th><th>设定后的环节分</th><th>强制录入原因（可选）</th></tr></thead><tbody>' + directRows +
    '</tbody></table></div><button class="button button-primary section-spaced" type="submit">保存页面中的成绩修正</button></form></details>' +
    '<form id="phase-override-import-form" class="inline-form section-spaced">' +
    '<div class="field full"><label for="phase-override-file">下载成绩模板，填写目标分后导入 CSV（原因可选）</label>' +
    '<input id="phase-override-file" class="input" type="file" accept=".csv,text/csv" required></div>' +
    '<button id="phase-override-template" class="button button-quiet" type="button">下载成绩模板</button>' +
    '<button class="button button-secondary" type="submit">导入并修正成绩</button></form>' +
    '<p class="small-note section-spaced">“设定后的环节分”会直接替换该队本环节成绩。未填写目标分的队伍会跳过；原因可不填，系统会记入默认原因。模板下载后成绩若发生变化，需重新下载。</p></div>';
}

function bindPhaseControls() {
  document.querySelectorAll("[data-action]").forEach(function (button) {
    button.addEventListener("click", async function () {
      const action = button.dataset.action;
      try {
        let successMessage = "操作已提交";
        if (action === "start") await api("/api/phase/start", { method: "POST" });
        if (action === "judge-open") await api("/api/judge/open", {
          method: "POST",
          body: JSON.stringify({ team_id: currentState.active_team.id, attempt_no: currentState.state.attempt_no })
        });
        if (action === "complete-group") await api("/api/phase/complete-group", { method: "POST" });
        if (action === "settle") await api("/api/phase/settle", { method: "POST" });
        if (action === "eliminate") {
          const result = await api("/api/phase/eliminate", { method: "POST" });
          successMessage = "已在投屏标记 " + result.eliminated_count + " 支队伍淘汰";
        }
        if (action === "advance") {
          await api("/api/phase/advance", { method: "POST" });
          successMessage = "已开始下一环节";
        }
        if (action === "buzzer-start") await api("/api/buzzer/start", { method: "POST", body: JSON.stringify({ seconds: 3 }) });
        if (action === "buzz-correct") await api("/api/buzzer/result", { method: "POST", body: JSON.stringify({ correct: true }) });
        if (action === "buzz-wrong") await api("/api/buzzer/result", { method: "POST", body: JSON.stringify({ correct: false }) });
        if (action === "buzzer-skip") await api("/api/buzzer/skip", { method: "POST" });
        if (["replay-group", "replay-phase", "replay-team"].includes(action)) {
          const scope = action === "replay-phase" ? "phase" : action === "replay-team" ? "team" : "group";
          const groupNo = Number(document.getElementById("replay-group").value);
          const teamId = Number(document.getElementById("replay-team")?.value || 0);
          const team = eligibleReplayTeam(teamId);
          const label = scope === "phase" ? "重赛整个环节" : scope === "team"
            ? "仅重赛" + (team ? team.name : "所选队伍") : "重赛第 " + groupNo + " 组";
          if (!window.confirm(label + "会使该范围当前成绩暂时失效，是否继续？")) return;
          await api("/api/phase/replay", {
            method: "POST",
            body: JSON.stringify({ scope: scope, group_no: groupNo, team_id: scope === "team" ? teamId : undefined })
          });
          successMessage = label + "已开始";
        }
        if (["restore-group", "restore-phase", "restore-team"].includes(action)) {
          const scope = action === "restore-phase" ? "phase" : action === "restore-team" ? "team" : "group";
          const groupNo = Number(document.getElementById("replay-group").value);
          const teamId = Number(document.getElementById("replay-team")?.value || 0);
          await api("/api/phase/replay/restore", {
            method: "POST",
            body: JSON.stringify({ phase: currentState.state.current_phase, scope: scope, group_no: groupNo,
              team_id: scope === "team" ? teamId : undefined })
          });
          successMessage = "已恢复重赛前成绩";
        }
        if (action === "draw") await api("/api/questions/draw", { method: "POST" });
        await refreshState();
        showToast(successMessage, "success");
      } catch (error) {
        showToast(error.message, "error");
      }
    });
  });
  const start = document.querySelector("[data-action='buzzer-start']");
  if (start && currentState.state.countdown_end_ms) tickCountdown("countdown");
  bindScoreForms();
}

function bindScoreForms() {
  const form1 = document.getElementById("phase1-form");
  if (form1) {
    loadPlayersIntoSelect();
    form1.addEventListener("submit", async function (event) {
      event.preventDefault();
      const button = form1.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        await api("/api/scores/phase1", {
          method: "POST",
          body: JSON.stringify({
            participant_id: Number(document.getElementById("player-select").value),
            score: Number(document.getElementById("player-score").value)
          })
        });
        form1.reset();
        await refreshState();
        showToast("选手成绩已保存，队伍平均分已更新", "success");
      } catch (error) { showToast(error.message, "error"); }
      finally { button.disabled = false; }
    });
    const importForm = document.getElementById("phase1-import-form");
    importForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      const file = document.getElementById("phase1-file").files[0];
      if (!file) return;
      if (file.size > 100000) return showToast("成绩 CSV 文件应小于100 KB", "error");
      const button = importForm.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        const result = await api("/api/scores/phase1/import", {
          method: "POST",
          body: JSON.stringify({ csv: await readCsvFileText(file) })
        });
        await refreshState();
        showToast("已导入 " + result.imported + " 名选手成绩", "success");
      } catch (error) { showToast(error.message, "error"); }
      finally { button.disabled = false; }
    });
  }
  ["phase3-form", "phase4-form"].forEach(function (id) {
    const form = document.getElementById(id);
    if (!form) return;
    populateTeamSelect();
    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      const isThree = id === "phase3-form";
      const tier = isThree ? Number(document.getElementById("score-tier").value) : Number(document.getElementById("revival-score").value);
      const result = isThree ? document.getElementById("score-result").value : "correct";
      const unanswered = result === "unanswered";
      const correct = !isThree || result === "correct";
      try {
        await api("/api/scores/team", {
          method: "POST",
          body: JSON.stringify({
            phase: isThree ? 3 : 4,
            team_id: Number(document.getElementById("score-team").value),
            value: isThree ? (correct ? tier : -tier) : tier,
            kind: isThree ? "answer" : "score",
            note: isThree ? (unanswered ? "第三环节未作答" : "第三环节档位判分") : "复活赛计分"
          })
        });
        form.reset();
        await refreshState();
        showToast("队伍环节分已更新", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  });
  const focusButton = document.getElementById("focus-score-team");
  if (focusButton) {
    focusButton.addEventListener("click", async function () {
      const teamId = Number(document.getElementById("score-team").value);
      if (!teamId) return showToast("请先选择当前答题队伍", "error");
      focusButton.disabled = true;
      try {
        await api("/api/projection/focus-team", {
          method: "POST", body: JSON.stringify({ team_id: teamId })
        });
        await refreshState();
        showToast("当前答题队伍已显示到投屏", "success");
      } catch (error) { showToast(error.message, "error"); }
      finally { focusButton.disabled = false; }
    });
  }
  const adjustForm = document.getElementById("adjust-form");
  if (adjustForm) {
    populateAdjustmentTeamSelect();
    adjustForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      try {
        await api("/api/scores/adjust", {
          method: "POST",
          body: JSON.stringify({
            phase: currentState.state.current_phase,
            team_id: Number(document.getElementById("adjust-team").value),
            value: Number(document.getElementById("adjust-value").value),
            note: document.getElementById("adjust-note").value
          })
        });
        adjustForm.reset();
        await refreshState();
        showToast("分数修正已保存", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  }
  bindDeveloperForceScoreForm();
}

function bindDeveloperForceScoreForm() {
  const forceScoreForm = document.getElementById("force-score-form");
  if (forceScoreForm) {
    populateAdjustmentTeamSelect("force-score-team");
    forceScoreForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      const teamSelect = document.getElementById("force-score-team");
      const value = Number(document.getElementById("force-score-value").value);
      const teamName = teamSelect.options[teamSelect.selectedIndex]?.text || "所选队伍";
      if (!window.confirm("将" + teamName + "第" + currentState.state.current_phase + "环节成绩设为" + value + "，并保留操作记录。确定继续吗？")) return;
      try {
        await api("/api/scores/override", {
          method: "POST",
          body: JSON.stringify({
            phase: currentState.state.current_phase,
            team_id: Number(teamSelect.value),
            value: value,
            note: document.getElementById("force-score-note").value
          })
        });
        forceScoreForm.reset();
        await refreshState();
        showToast("开发者强制录入已保存", "success");
      } catch (error) { showToast(error.message, "error"); }
    });
  }
  const directForm = document.getElementById("direct-score-override-form");
  if (directForm) {
    directForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      const phase = Number(currentState.state.current_phase);
      const scoreKey = { 2: "phase2", 3: "phase3", 4: "phase4", 5: "judge_average" }[phase];
      const csvCell = function (value) {
        let text = String(value ?? "");
        if (/^\s*[=+@-]/.test(text)) text = "'" + text;
        return '"' + text.replaceAll('"', '""') + '"';
      };
      const rows = [["环节编号", "队伍编号", "队伍名称", "当前环节成绩", "设定后的环节分", "强制录入原因"].join(",")];
      for (const row of directForm.querySelectorAll("tbody tr[data-team-id]")) {
        const targetText = row.querySelector("[data-override-target]").value.trim();
        if (!targetText) continue;
        const team = (currentState.teams || []).find(function (item) {
          return Number(item.id) === Number(row.dataset.teamId);
        });
        if (!team) continue;
        const target = Number(targetText);
        if (!Number.isFinite(target)) return showToast("目标成绩须为有效数字", "error");
        const baseline = team[scoreKey];
        if (baseline != null && Math.abs(target - Number(baseline)) < 1e-9) continue;
        const note = row.querySelector("[data-override-note]").value.trim();
        rows.push([
          phase, team.team_no, csvCell(team.name), baseline ?? "", targetText, csvCell(note)
        ].join(","));
      }
      if (rows.length === 1) return showToast("目标分与当前成绩相同或未填写，没有需要修正的内容", "error");
      const button = directForm.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        const result = await api("/api/scores/override/import", {
          method: "POST", body: JSON.stringify({ phase: phase, csv: rows.join("\r\n") })
        });
        await refreshState();
        showToast("已修正 " + result.updated + " 支队伍", "success");
      } catch (error) { showToast(error.message, "error"); }
      finally { button.disabled = false; }
    });
  }
  const importForm = document.getElementById("phase-override-import-form");
  if (importForm) {
    document.getElementById("phase-override-template").addEventListener("click", downloadPhaseOverrideCsv);
    importForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      const file = document.getElementById("phase-override-file").files[0];
      if (!file) return;
      if (file.size > 100000) return showToast("成绩 CSV 文件应小于100 KB", "error");
      const button = importForm.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        const result = await api("/api/scores/override/import", {
          method: "POST",
          body: JSON.stringify({
            phase: currentState.state.current_phase,
            csv: await readCsvFileText(file)
          })
        });
        await refreshState();
        showToast("已修正 " + result.updated + " 支队伍，跳过 " + result.skipped + " 行", "success");
      } catch (error) { showToast(error.message, "error"); }
      finally { button.disabled = false; }
    });
  }
}

async function loadPlayersIntoSelect() {
  const select = document.getElementById("player-select");
  if (!select) return;
  const form = select.form;
  const complete = document.querySelector("[data-action='complete-group']");
  if (complete) complete.disabled = true;
  try {
    const result = await api("/api/players");
    if (!select.isConnected) return;
    const players = result.players;
    const pending = players.filter(function (player) { return player.phase1_score == null; });
    const scored = players.filter(function (player) { return player.phase1_score != null; });
    const scoreInput = form.querySelector("#player-score");
    select.innerHTML = pending.concat(scored).map(function (player) {
      return '<option value="' + player.id + '">队伍' + String(player.team_no).padStart(2, "0") + " · " +
        escapeHtml(player.team_name) + " · 成员" + player.member_no + " · " + escapeHtml(player.name) + " · " +
        (player.phase1_score == null ? "未录分" : "已录 " + scoreText(player.phase1_score)) + "</option>";
    }).join("");
    select.addEventListener("change", function () {
      const player = players.find(function (item) { return item.id === Number(select.value); });
      scoreInput.value = player ? player.phase1_score ?? "" : "";
    });
    select.dispatchEvent(new Event("change"));
    document.getElementById("phase1-progress-label").textContent = "已录入 " + scored.length + " / 114 人";
    document.getElementById("phase1-progress").style.width = Math.min(scored.length / 114 * 100, 100) + "%";
    form.querySelector("button[type=submit]").disabled = players.length === 0;
    if (complete) complete.disabled = scored.length !== 114;
    const template = document.getElementById("phase1-template");
    template.disabled = players.length === 0;
    template.addEventListener("click", function () { downloadPhase1Csv(players); });
  } catch (error) { showToast(error.message, "error"); }
}

function downloadPhase1Csv(players) {
  const csvName = function (value) {
    let name = String(value);
    if (/^\s*[=+@-]/.test(name)) name = "'" + name;
    return '"' + name.replaceAll('"', '""') + '"';
  };
  const data = ["队伍编号,成员序号,个人得分,队伍名称,选手姓名"];
  for (const player of players) {
    data.push([
      player.team_no, player.member_no, player.phase1_score ?? "", csvName(player.team_name), csvName(player.name)
    ].join(","));
  }
  const url = URL.createObjectURL(new Blob(["\ufeff" + data.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "第一环节成绩模板.csv";
  link.click();
  window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

function downloadPhaseOverrideCsv() {
  const phase = Number(currentState.state.current_phase);
  const scoreKey = { 2: "phase2", 3: "phase3", 4: "phase4", 5: "judge_average" }[phase];
  const csvText = function (value) {
    let text = String(value ?? "");
    if (/^\s*[=+@-]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const rows = [["环节编号", "队伍编号", "队伍名称", "当前环节成绩", "设定后的环节分", "强制录入原因"].join(",")];
  for (const team of currentState.teams || []) {
    rows.push([
      phase, team.team_no, csvText(team.name), team[scoreKey] ?? "", "", ""
    ].join(","));
  }
  const url = URL.createObjectURL(new Blob(["\ufeff" + rows.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "第" + phase + "环节成绩修正模板.csv";
  link.click();
  window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

function populateTeamSelect() {
  const select = document.getElementById("score-team");
  if (!select || !currentState) return;
  const currentGroup = new Set(currentState.active_group_ids || []);
  select.innerHTML = currentState.teams.filter(function (team) { return currentGroup.has(team.id); }).map(function (team) {
    return '<option value="' + team.id + '">' + escapeHtml(team.name) + "</option>";
  }).join("");
}

function eligibleReplayTeam(teamId) {
  const team = (currentState.teams || []).find(function (item) { return Number(item.id) === Number(teamId); });
  if (!team) return null;
  const groupNo = Number((currentState.phase_team_groups || {})[team.id]);
  return groupNo > 0 && groupNo <= currentState.state.group_no ? team : null;
}

async function populateAdjustmentTeamSelect(selectId) {
  const select = document.getElementById(selectId || "adjust-team");
  if (!select || !currentState) return;
  try {
    const result = await api("/api/players");
    const allowed = new Set(currentState.phase_team_ids || []);
    const teams = new Map();
    result.players.forEach(function (player) {
      if (allowed.has(player.team_id)) teams.set(player.team_id, player);
    });
    select.innerHTML = Array.from(teams.values()).map(function (team) {
      return '<option value="' + team.team_id + '">' + escapeHtml(team.team_name) + "</option>";
    }).join("");
  } catch (error) { showToast(error.message, "error"); }
}

function tickCountdown(targetId) {
  const target = document.getElementById(targetId || "countdown");
  if (!target || !currentState || !currentState.state.countdown_end_ms) return;
  function draw() {
    const remaining = Math.max(0, currentState.state.countdown_end_ms - (Date.now() + serverTimeOffsetMs));
    target.textContent = remaining > 0 ? (remaining / 1000).toFixed(1) + " 秒" : "可以抢答";
    const skip = document.querySelector("[data-action='buzzer-skip']");
    if (skip) skip.disabled = remaining > 0;
    if (remaining > 0 && document.body.contains(target)) window.setTimeout(draw, 80);
  }
  draw();
}

function renderSchedule() {
  const data = currentState;
  const state = data.state;
  const groupInfo = data.phase_team_counts[state.current_phase] || (state.current_phase === 1 ? 38 : 0);
  let html = pageHeading("赛程与分组", "裁判推进环节和分组；只有本环节结算后才能进入下一环节。", phaseControls(state));
  html += phaseStrip(state) + statusBanner(state);
  html += '<section class="content-grid"><article class="card"><div class="card-header"><div><h2>环节控制</h2><p>当前第 ' + state.current_phase + " 环节，第 " +
    state.group_no + " / " + state.group_count + " 组</p></div></div><div class=\"card-body\"><div class=\"ops-stack\">";
  html += '<div class="operation-box"><h3>当前参赛范围</h3><p>投屏只列出本环节仍参赛的队伍。当前环节人数来自已结算的晋级结果。</p><span class="active-tag">' + data.total_teams + " 支队伍</span></div>";
  html += '<div class="operation-box"><h3>本组进度</h3><p>本环节最多分为 ' + state.group_count + " 批。完成本组后，系统切换到下一组；最后一组完成后进入待裁判结算。</p><div class=\"progress-track\"><div class=\"progress-fill\" style=\"width:" +
    Math.round(state.group_no / state.group_count * 100) + '%"></div></div></div>';
  html += '<div class="operation-box"><h3>结算闸门</h3><p>待裁判确认结算后，才生成晋级名单和阶段排名分。未结算时下一环节按钮不可用。</p></div>';
  html += "</div></div></article><article class=\"card\"><div class=\"card-header\"><div><h2>环节得分口径</h2><p>已确认的赛事规则</p></div></div><div class=\"card-body\">";
  html += '<ul class="rule-list"><li>第一环节录入114名选手分数，队伍分为三人平均分。</li><li>第二环节抢答答对加10分，答错扣10分，直接计入队伍总分。</li><li>第三环节选择10、20或30分档，答错扣相应分数。</li><li>第四环节单独计分，复活赛前两名进入第五环节。</li><li>第一阶段前三环节前10名按50至41分赋分，复活赛晋级2队统一40分；第五环节按评委平均分排名赋分。</li></ul>';
  html += "</div></article></section>";
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
}

function renderScores() {
  const data = currentState;
  const finalSettled = data.state.current_phase === 5 && data.state.status === "settled";
  let html = pageHeading("成绩与晋级", "环节原始分、阶段排名分和比赛总分分开记录。", "");
  html += '<section class="stat-grid">' +
    statCard("当前环节参赛队", String(data.total_teams), "不显示已淘汰队伍") +
    statCard("第一阶段赋分", "50–41 / 40", "前10名按名次赋分，复活队统一40分") +
    statCard("第二阶段赋分", "50–28", "第五环节排名分") +
    statCard("总分口径", "阶段分相加", "第一阶段分 + 第二阶段分") +
    "</section>";
  html += '<section class="card"><div class="card-header"><div><h2>' + (finalSettled ? "比赛最终排名" : "当前环节成绩榜") + '</h2><p>' + escapeHtml(data.phase_name) + " · " + statusText(data.state.status) + "</p></div></div>" +
    scoreTable(data.teams, data.state.current_phase) + "</section>";
  html += '<section class="card section-spaced"><div class="card-header"><div><h2>当前环节成绩修正</h2><p>修正会记录分数差值、操作人和原因；第一环节队伍成绩由成员个人分计算。</p></div></div><div class="card-body"><form id="adjust-form" class="form-grid">' +
    '<div class="field"><label for="adjust-team">队伍</label><select id="adjust-team" class="select" required></select></div>' +
    '<div class="field"><label for="adjust-phase">环节</label><select id="adjust-phase" class="select"><option value="' + data.state.current_phase + '">' + escapeHtml(data.phase_name) + ' · 当前</option></select></div>' +
    '<div class="field"><label for="adjust-value">分数调整值</label><input id="adjust-value" class="input" type="number" step="0.01" required placeholder="例如 2 或 -2"></div>' +
    '<div class="field"><label for="adjust-note">调整原因</label><input id="adjust-note" class="input" required maxlength="300" placeholder="填写裁判修正原因"></div>' +
    '<div class="full form-actions"><button class="button button-primary" type="submit">确认修正分数</button></div></form></div></section>';
  const forceScoreBox = developerScoreOverrideBox(data.state);
  if (forceScoreBox) html += '<section class="card section-spaced"><div class="card-header"><div><h2>开发者强制录入</h2><p>直接设定本环节目标成绩，保留原始记录并写入原因。</p></div></div><div class="card-body"><div class="ops-stack">' + forceScoreBox + '</div></div></section>';
  document.getElementById("main-content").innerHTML = html;
  const teamSelect = document.getElementById("adjust-team");
  teamSelect.innerHTML = data.teams.map(function (team) { return '<option value="' + team.id + '">' + escapeHtml(team.name) + "</option>"; }).join("");
  document.getElementById("adjust-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    try {
      await api("/api/scores/adjust", {
        method: "POST",
        body: JSON.stringify({
          team_id: Number(teamSelect.value),
          phase: Number(document.getElementById("adjust-phase").value),
          value: Number(document.getElementById("adjust-value").value),
          note: document.getElementById("adjust-note").value
        })
      });
      await refreshState();
      showToast("分数修正已记录", "success");
    } catch (error) { showToast(error.message, "error"); }
  });
  bindDeveloperForceScoreForm();
}

async function renderTeams() {
  const container = document.getElementById("main-content");
  container.innerHTML = pageHeading("队伍与选手", "管理台账包含38支队伍和114名选手。", "") +
    '<section class="card"><div class="card-header"><div><h2>选手名册</h2><p>正式名单导入后，测试账号会继续关联到对应队员。</p></div></div><div class="card-body"><p class="small-note">正在读取选手名单…</p></div></section>';
  try {
    const result = await api("/api/players");
    const groupedPlayers = result.players.reduce(function (teams, player) {
      const key = String(player.team_id);
      if (!teams.has(key)) teams.set(key, { team_no: player.team_no, team_name: player.team_name, players: [] });
      teams.get(key).players.push(player);
      return teams;
    }, new Map());
    const rows = Array.from(groupedPlayers.values()).map(function (team) {
      const teamLabel = "队伍" + String(team.team_no).padStart(2, "0");
      const playerRows = team.players.map(function (player) {
        const playerSearch = [player.member_no, player.name].join(" ").toLowerCase();
        return '<tr class="roster-player-row" data-player-search="' + escapeHtml(playerSearch) + '"><td>' +
          escapeHtml(player.member_no) + "</td><td>" + escapeHtml(player.name) + "</td><td>" +
          scoreText(player.phase1_score) + "</td></tr>";
      }).join("");
      const teamSearch = [teamLabel, team.team_no, team.team_name].join(" ").toLowerCase();
      return '<details class="roster-team" data-team-search="' + escapeHtml(teamSearch) + '"><summary><strong>' +
        escapeHtml(teamLabel) + '</strong><span class="muted-tag">' + team.players.length +
        '名选手</span></summary><div class="table-wrap roster-team-members"><table><thead><tr><th>成员序号</th>' +
        '<th>选手姓名</th><th>第一环节个人分</th></tr></thead><tbody>' + playerRows +
        "</tbody></table></div></details>";
    }).join("");
    const importForm = currentUser.role === "developer"
      ? '<section class="card section-spaced"><div class="card-header"><div><h2>导入正式名单</h2><p>表格列：队伍编号、队伍名称、成员序号、选手姓名；每队3人。</p></div><a class="button button-secondary" href="/api/roster/template" download>下载名单模板</a></div><div class="card-body"><form id="roster-form" class="inline-form"><div class="field full"><label for="roster-file">选择名单 CSV 文件</label><input id="roster-file" class="input" type="file" accept=\".csv,text/csv\" required></div><button class="button button-primary" type="submit">校验并导入114名选手</button></form><p class="small-note">导入前系统校验38队、每队3人和成员序号，不完整时整批拒绝。</p></div></section>'
      : "";
    container.innerHTML = pageHeading("队伍与选手", "管理台账包含38支队伍和114名选手。", "") + importForm +
      '<section class="card section-spaced"><div class="card-header"><div><h2>选手名册</h2><p>当前为本地测试占位名单，正式参赛名单待导入。</p></div><span class="status-tag">' +
      result.players.length + " 名选手</span></div><div class=\"card-body\"><div class=\"search-row\"><input id=\"team-search\" class=\"input\" placeholder=\"搜索队伍或选手\" aria-label=\"搜索队伍或选手\"></div><div id=\"roster-team-list\" class=\"roster-team-list\">" +
      rows + '</div><p id="team-search-empty" class="empty-state" hidden>没有找到匹配的队伍或选手。</p></div></section>';
    document.getElementById("team-search").addEventListener("input", function () {
      const query = this.value.trim().toLowerCase();
      let visibleTeams = 0;
      document.querySelectorAll("#roster-team-list .roster-team").forEach(function (team) {
        const teamMatches = team.dataset.teamSearch.includes(query);
        const players = team.querySelectorAll(".roster-player-row");
        const matchingPlayer = Array.from(players).some(function (player) {
          return player.dataset.playerSearch.includes(query);
        });
        team.hidden = query !== "" && !teamMatches && !matchingPlayer;
        if (!team.hidden) visibleTeams += 1;
        team.open = query !== "";
        players.forEach(function (player) {
          player.hidden = query !== "" && !teamMatches && !player.dataset.playerSearch.includes(query);
        });
      });
      document.getElementById("team-search-empty").hidden = visibleTeams !== 0;
    });
    const importFormElement = document.getElementById("roster-form");
    if (importFormElement) importFormElement.addEventListener("submit", async function (event) {
      event.preventDefault();
      const file = document.getElementById("roster-file").files[0];
      if (!file) return;
      const text = await readCsvFileText(file);
      const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(function (line) { return line.trim(); });
      const header = lines.shift().split(",").map(function (cell) { return cell.trim().toLowerCase(); });
      const columnNames = {
        team_no: ["队伍编号", "队号", "team_no"],
        team_name: ["队伍名称", "team_name"],
        member_no: ["成员序号", "member_no"],
        player_name: ["选手姓名", "选手", "player_name"]
      };
      const index = {};
      Object.keys(columnNames).forEach(function (field) {
        index[field] = columnNames[field].map(function (name) { return header.indexOf(name); }).find(function (position) { return position >= 0; });
        if (index[field] == null) index[field] = -1;
      });
      if (Object.values(index).some(function (value) { return value < 0; })) {
        showToast("表格列应包含队伍编号、队伍名称、成员序号和选手姓名", "error");
        return;
      }
      const parsed = lines.map(function (line) {
        const cells = line.split(",");
        return {
          team_no: cells[index.team_no],
          team_name: cells[index.team_name],
          member_no: cells[index.member_no],
          player_name: cells[index.player_name]
        };
      });
      try {
        await api("/api/roster/import", { method: "POST", body: JSON.stringify({ rows: parsed }) });
        showToast("正式名单已导入", "success");
        await refreshState();
        await renderTeams();
      } catch (error) { showToast(error.message, "error"); }
    });
  } catch (error) { showToast(error.message, "error"); }
}

async function renderQuestions() {
  const canEdit = currentUser.role === "developer";
  const phaseOptions = '<option value="0">通用题库 · 第二至第四环节</option><option value="2">第二环节 · 抢答</option><option value="3">第三环节 · 风险选题</option><option value="4">第四环节 · 复活赛</option>';
  let html = pageHeading("题库与重赛", "重赛时排除本次参赛队伍以前做过的题，其他队伍用过的题仍可抽取。", "");
  const drawAction = [2, 4].includes(currentState.state.current_phase)
    ? '<button class="button button-secondary button-small" data-action="draw">为当前组抽题</button>'
    : '<span class="small-note">第三环节由选手选择分档后抽题</span>';
  html += '<section class="content-grid"><article class="card"><div class="card-header"><div><h2>当前组题目</h2><p>开发者维护题库，裁判负责抽题和重赛。</p></div>' + drawAction + '</div><div id="current-questions" class="card-body"><p class="small-note">正在读取题目…</p></div></article>';
  html += '<article class="card"><div class="card-header"><div><h2>题库录入</h2><p>' + (canEdit ? "仅开发者可新增题目。" : "当前账号可抽题和重赛，不能修改题库。") + "</p></div></div><div class=\"card-body\">";
  if (canEdit) {
    html += '<form id="question-form" class="form-grid"><div class="field"><label for="question-phase">题库范围</label><select id="question-phase" class="select">' + phaseOptions + '</select></div>' +
      '<div class="field" id="tier-field"><label for="question-tier">风险选题分档</label><select id="question-tier" class="select"><option value="10">10分</option><option value="20">20分</option><option value="30">30分</option></select></div>' +
      '<div class="field full"><label for="question-prompt">题目内容</label><textarea id="question-prompt" class="textarea" rows="4" required placeholder="输入题目"></textarea></div>' +
      '<div class="field full"><label for="question-options">四个选项（每行一个）</label><textarea id="question-options" class="textarea" rows="4" required placeholder="每行填写一个选项，共四行"></textarea></div>' +
      '<div class="field full"><label for="question-answer">正确答案（填写选项内容）</label><input id="question-answer" class="input" required placeholder="例如：7"></div>' +
      '<div class="full form-actions"><button class="button button-primary" type="submit">加入题库</button></div></form>';
  } else {
    html += '<div class="warning-box">题库内容由开发者维护。当前环节、分组和本轮已经抽取的题目会显示在左侧。</div>';
  }
  html += '</div></article></section><section class="card section-spaced"><div class="card-header"><div><h2>独立题库 <span id="question-bank-count" class="small-note"></span></h2><p>题目与赛程分开保存；当前为可替换的10以内加减法演示题库。</p></div></div><div id="question-bank-list" class="card-body"><p class="small-note">正在读取题库…</p></div></section>';
  document.getElementById("main-content").innerHTML = html;
  bindPhaseControls();
  loadCurrentQuestions();
  loadQuestionBank();
  const phaseSelect = document.getElementById("question-phase");
  if (phaseSelect) {
    phaseSelect.addEventListener("change", function () {
      document.getElementById("tier-field").classList.toggle("is-hidden", !["0", "3"].includes(this.value));
    });
    phaseSelect.dispatchEvent(new Event("change"));
    document.getElementById("question-form").addEventListener("submit", async function (event) {
      event.preventDefault();
      try {
        await api("/api/questions", {
          method: "POST",
          body: JSON.stringify({
            phase: Number(phaseSelect.value),
            tier: ["0", "3"].includes(phaseSelect.value) ? Number(document.getElementById("question-tier").value) : null,
            prompt: document.getElementById("question-prompt").value,
            options: document.getElementById("question-options").value.split(/\r?\n/).map(function (option) { return option.trim(); }).filter(Boolean),
            answer: document.getElementById("question-answer").value.trim()
          })
        });
        this.reset();
        phaseSelect.dispatchEvent(new Event("change"));
        showToast("题目已加入题库", "success");
        loadQuestionBank();
      } catch (error) { showToast(error.message, "error"); }
    });
  }
}

function questionOptionsHtml(options) {
  if (!Array.isArray(options) || options.length !== 4) return "";
  return '<div class="question-options">' + options.map(function (option, index) {
    return "<span><strong>" + "ABCD"[index] + ".</strong> " + escapeHtml(option) + "</span>";
  }).join("") + "</div>";
}

function questionAnswerHtml(question) {
  if (!question.answer) return "";
  const index = Array.isArray(question.options) ? question.options.indexOf(question.answer) : -1;
  const answer = index >= 0 ? "正确答案：" + "ABCD"[index] + ". " + question.answer : "答案提示：" + question.answer;
  return '<p class="small-note">' + escapeHtml(answer) + "</p>";
}

async function loadQuestionBank() {
  const container = document.getElementById("question-bank-list");
  if (!container) return;
  try {
    const result = await api("/api/questions/list");
    const questions = result.questions;
    const count = document.getElementById("question-bank-count");
    if (count) count.textContent = "· " + questions.length + " 道";
    if (!questions.length) {
      container.innerHTML = '<div class="empty-state">题库还是空的，可以在上方添加题目。</div>';
      return;
    }
    const phaseNames = { 0: "通用", 2: "第二环节", 3: "第三环节", 4: "第四环节" };
    const questionItems = function (items) { return items.map(function (question) {
      return "<li><strong>" + escapeHtml(question.prompt) + "</strong> <span class=\"status-tag\">" +
        escapeHtml(phaseNames[question.phase] || "题目") + (question.tier ? " · " + question.tier + "分档" : "") + "</span>" +
        questionOptionsHtml(question.options) + questionAnswerHtml(question) + "</li>";
    }).join(""); };
    const tiers = [10, 20, 30];
    const tabs = tiers.map(function (tier) {
      const tierCount = questions.filter(function (question) { return Number(question.tier) === tier; }).length;
      return '<button class="button question-tier-tab" type="button" aria-pressed="false" data-question-tier="' + tier + '"><strong>' +
        tier + '分档</strong><span>' + tierCount + ' 道题</span></button>';
    }).join("");
    const unclassified = questions.filter(function (question) { return !tiers.includes(Number(question.tier)); });
    container.innerHTML = '<div class="question-tier-tabs" role="group" aria-label="按分档浏览题库">' + tabs +
      '</div><div id="question-bank-tier-panel" class="question-bank-category-panel" aria-live="polite"></div>' +
      (unclassified.length ? '<details class="question-bank-other"><summary>未分档题目 · ' + unclassified.length + ' 道</summary><ol class="question-list">' + questionItems(unclassified) + "</ol></details>" : "");
    const panel = document.getElementById("question-bank-tier-panel");
    const renderTier = function (tier) {
      selectedQuestionTier = tier;
      const tierQuestions = questions.filter(function (question) { return Number(question.tier) === tier; });
      panel.innerHTML = tierQuestions.length
        ? '<ol class="question-list">' + questionItems(tierQuestions) + "</ol>"
        : '<div class="empty-state">这个分档暂时没有题目。</div>';
      container.querySelectorAll("[data-question-tier]").forEach(function (button) {
        const active = Number(button.dataset.questionTier) === tier;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", active ? "true" : "false");
      });
    };
    container.querySelectorAll("[data-question-tier]").forEach(function (button) {
      button.addEventListener("click", function () { renderTier(Number(button.dataset.questionTier)); });
    });
    renderTier(tiers.includes(selectedQuestionTier) ? selectedQuestionTier : 10);
  } catch (error) {
    container.innerHTML = '<div class="warning-box">' + escapeHtml(error.message) + "</div>";
  }
}

async function loadCurrentQuestions() {
  const targets = ["current-questions", "active-question", "player-question", "projection-question"]
    .map(function (id) { return document.getElementById(id); })
    .filter(Boolean);
  if (!targets.length) return;
  try {
    const result = await api("/api/questions/current");
    if (!result.questions.length) {
      const message = currentState.state.current_phase === 3 && currentUser.role === "player"
        ? '<div class="empty-state">先选择风险分档，系统会为本队抽取一道未做过的题。</div>'
        : '<div class="empty-state">当前还没有抽题。开始比赛前，请先为本组抽题。</div>';
      targets.forEach(function (target) { target.innerHTML = message; });
      return;
    }
    const items = result.questions.map(function (question) {
      return "<li><strong>" + escapeHtml(question.slot_no) + ".</strong> " + escapeHtml(question.prompt) +
        (currentState.state.current_phase === 3 && question.tier ? ' <span class=\"status-tag\">' + question.tier + "分档</span>" : "") +
        questionOptionsHtml(question.options) + questionAnswerHtml(question) + "</li>";
    }).join("");
    targets.forEach(function (target) {
      target.innerHTML = '<ol class="question-list">' + items + "</ol>";
    });
  } catch (error) {
    targets.forEach(function (target) { target.innerHTML = '<div class="warning-box">' + escapeHtml(error.message) + "</div>"; });
  }
}

async function renderJudges() {
  const container = document.getElementById("main-content");
  container.innerHTML = pageHeading("评委评分监控", "第五环节按四项权重计算评委总分，全部30名评委确认后去掉6个最高和6个最低。", "") +
    '<section class="card"><div class="card-header"><div><h2>各队评委确认进度</h2><p>完成30 / 30后，裁判可结算第五环节。</p></div></div><div class="card-body"><p class="small-note">正在读取评委进度…</p></div></section>';
  try {
    const result = await api("/api/judge/progress");
    const rows = result.teams.map(function (team) {
      const count = Number(team.confirmed || 0);
      return "<tr><td>" + team.team_no + "</td><td>" + escapeHtml(team.name) +
        '</td><td><div class="progress-track"><div class="progress-fill" style="width:' + Math.min(100, count / 30 * 100) +
        '%"></div></div></td><td>' + count + " / 30</td></tr>";
    }).join("");
    container.innerHTML = pageHeading("评委评分监控", "第五环节按四项权重计算评委总分，全部30名评委确认后去掉6个最高和6个最低。", "") +
      '<section class="card"><div class="card-header"><div><h2>各队评委确认进度</h2><p>完成30 / 30后，裁判可结算第五环节。</p></div></div><div class="table-wrap"><table><thead><tr><th>队号</th><th>队伍</th><th>确认进度</th><th>人数</th></tr></thead><tbody>' +
      rows + "</tbody></table></div></section>";
  } catch (error) { showToast(error.message, "error"); }
}

function renderPlayer() {
  if (currentUser.role === "player_test" && !currentUser.player_id) {
    document.getElementById("main-content").innerHTML =
      '<section class="player-card player-test-empty"><p class="eyebrow">选手端 · 测试模式</p><h1>先选择一名测试选手</h1>' +
      '<p>页面顶部可切换114名选手。选择后，这个标签页会以该选手身份进入当前比赛环节。</p></section>';
    return;
  }
  const team = currentState.teams[0];
  const state = currentState.state;
  const currentPlayer = team && (team.players || []).find(function (player) {
    return Number(player.id) === Number(currentUser.player_id);
  });
  const isTestAccount = currentUser.role === "player_test";
  const currentAccountMarkup = currentPlayer
    ? '<div class="player-current-account"><span>' + (isTestAccount ? "当前模拟选手账号" : "当前登录账号对应选手") + '</span><strong>成员' +
      escapeHtml(currentPlayer.member_no) + " · " + escapeHtml(currentPlayer.name) +
      '</strong><small>' + (isTestAccount
        ? "模拟账号：" + escapeHtml(currentUser.selected_player_username || "未关联选手账号") + " · 测试入口：选手测试账号"
        : "账号：" + escapeHtml(currentUser.username)) + "</small></div>" : "";
  const active = currentState.active_group_ids.includes(currentUser.team_id);
  const completedReplay = (currentState.completed_replay_team_ids || []).includes(Number(currentUser.team_id));
  const direct = state.current_phase === 4 && (currentState.qualified_direct_ids || []).includes(currentUser.team_id);
  const groupInfo = state.current_phase === 2 && currentState.player_group_no
    ? "本队随机分在第 " + currentState.player_group_no + " 组；当前进行第 " + state.group_no + " 组。"
    : state.current_phase === 3 && currentState.player_order_no
      ? "本队抽取的上场顺序为第 " + currentState.player_order_no + " 位，分在第 " + currentState.player_group_no + " 组；当前进行第 " + state.group_no + " 组。"
      : "";
  let action = "";
  if (state.current_phase === 2 && state.status === "running" && active) {
    action = '<div id="player-question"></div><p id="player-countdown" class="countdown-large" aria-live="polite"></p><button id="player-buzz" class="button button-primary button-wide buzz-button" type="button">抢答</button><p class="small-note">倒计时结束前点击无效；只有当前分组可以抢答。</p>';
  } else if (state.current_phase === 3 && state.status === "running" && active) {
    action = '<div id="player-question"></div><p class="small-note">选择档位后系统会抽取本队未做过的题。</p><div class="toolbar"><button class="button button-secondary" data-tier="10">选择10分</button><button class="button button-secondary" data-tier="20">选择20分</button><button class="button button-secondary" data-tier="30">选择30分</button></div>';
  } else if (state.status === "pending_settlement") {
    action = '<div class="warning-box">当前环节等待裁判确认结算，选手端暂不能进入下一环节。</div>';
  } else if (direct) {
    action = '<div class="success-box">本队已直通第五环节，等待复活赛结束。</div>';
  } else if (!active) {
    const waiting = completedReplay
      ? "本队已完成单队重赛，当前组由其他队伍继续比赛。"
      : currentState.active_replay?.scope === "team"
      ? "本次仅 " + currentState.active_replay.team_name + " 进行单队重赛。"
      : "本队不在当前上场组。" + groupInfo;
    action = '<div class="warning-box">' + escapeHtml(waiting) + ' 页面会随裁判推进自动更新。</div>';
  }
  const name = team ? team.name : "未关联队伍";
  const total = team ? team.prelim_total : 0;
  const personalPhase1Score = state.current_phase === 1 && currentPlayer
    ? '<div class="player-score-individual" role="status" aria-live="polite" aria-atomic="true"><span>本人第一环节个人得分</span><strong>' +
      (currentState.my_phase1_score == null ? "待录入" : scoreText(currentState.my_phase1_score)) + "</strong></div>"
    : "";
  const scoreBreakdown = team ? '<div class="player-score-breakdown">' +
    '<div><span>第一环节</span><strong>' + scoreText(team.phase1) + '</strong></div>' +
    '<div><span>第二环节</span><strong>' + scoreText(team.phase2) + '</strong></div>' +
    '<div><span>第三环节</span><strong>' + scoreText(team.phase3) + '</strong></div>' +
    '<div><span>复活赛</span><strong>' + scoreText(team.phase4) + '</strong></div>' +
    '<div><span>第一阶段名次分</span><strong>' + scoreText(team.stage1_points) + '</strong></div>' +
    '<div><span>第五环节平均分</span><strong>' + scoreText(team.judge_average) + '</strong></div>' +
    '<div><span>第二阶段名次分</span><strong>' + scoreText(team.stage2_points) + '</strong></div>' +
    '<div><span>比赛总分</span><strong>' + scoreText(team.final_total) + '</strong></div></div>' : "";
  document.getElementById("main-content").innerHTML =
    '<section class="player-card"><p class="eyebrow">选手端 · ' + escapeHtml(currentState.role_name) + '</p><h1>' + escapeHtml(name) +
    '</h1>' + currentAccountMarkup + '<p class="player-member"><span>队伍成员：</span>' +
    (team ? team.players.map(function (p) { return "成员" + escapeHtml(p.member_no) + " · " + escapeHtml(p.name); }).join("　") : "") +
    '</p><div class="player-score"><span>前三环节累计分</span><strong>' + scoreText(total) +
    '</strong></div>' + personalPhase1Score + '<div class="player-stage"><span class="status-tag">第 ' + state.current_phase + " / 5 环节</span><h2>" +
    escapeHtml(currentState.phase_name) + '</h2><p>当前状态：' + statusText(state.status) + "</p></div>" + action +
    scoreBreakdown +
    '<div class="player-stages">' + phaseStrip(state) + "</div></section>";
  const buzz = document.getElementById("player-buzz");
  tickCountdown("player-countdown");
  if (buzz) buzz.addEventListener("click", async function () {
    if (!state.countdown_end_ms || Date.now() + serverTimeOffsetMs < state.countdown_end_ms) return;
    buzz.disabled = true;
    try {
      const result = await api("/api/buzzer/press", { method: "POST" });
      if (result.reason !== "too_early") showToast(result.message, result.accepted ? "success" : "");
    } catch (error) { showToast(error.message, "error"); }
    finally { buzz.disabled = false; }
  });
  document.querySelectorAll("[data-tier]").forEach(function (button) {
    button.addEventListener("click", async function () {
      document.querySelectorAll("[data-tier]").forEach(function (node) { node.disabled = true; });
      try {
        const result = await api("/api/questions/select-tier", {
          method: "POST",
          body: JSON.stringify({ tier: Number(button.dataset.tier) })
        });
        const target = document.getElementById("player-question");
        if (target) target.innerHTML = '<div class="question-display"><span class="status-tag">' + result.question.tier +
          "分档</span><p>" + escapeHtml(result.question.prompt) + "</p>" + questionOptionsHtml(result.question.options) + "</div>";
        showToast("题目已抽取", "success");
      } catch (error) {
        document.querySelectorAll("[data-tier]").forEach(function (node) { node.disabled = false; });
        showToast(error.message, "error");
      }
    });
  });
}

function renderJudge() {
  const state = currentState.state;
  const team = currentState.active_team;
  const showingTeam = state.current_phase === 5 && state.status === "running" && team;
  const saved = currentState.my_judge_score;
  const scoreKey = showingTeam ? team.id + ":" + state.attempt_no : "";
  const activeForm = document.getElementById("judge-form");
  if (activeForm && activeForm.dataset.scoreKey === scoreKey && currentState.judge_scoring_open && !saved?.confirmed) {
    return;
  }
  let body = "";
  if (showingTeam) {
    const memberNames = team.players.map(function (p) { return escapeHtml(p.name); }).join("、");
    let form;
    if (saved && saved.confirmed) {
      form = '<div class="success-box">本队评分已确认并锁定。综合分：' + scoreText(saved.weighted) +
        '<p>专业性 ' + scoreText(saved.professional) + ' · 规范性 ' + scoreText(saved.standard) +
        ' · 沟通效果 ' + scoreText(saved.communication) + ' · 现场感染力 ' + scoreText(saved.stage_presence) + "</p></div>";
    } else if (currentState.judge_scoring_open) {
      form = '<form id="judge-form" data-score-key="' + scoreKey + '"><div class="score-entry-grid">' +
        scoreInput("professional", "专业性 · 40%") +
        scoreInput("standard", "规范性 · 20%") +
        scoreInput("communication", "沟通效果 · 20%") +
        scoreInput("stage_presence", "现场感染力 · 20%") +
        '</div><p class="small-note">每项0至100分。系统按权重合成单名评委总分；确认后锁定，如需重新评分由裁判重赛。</p><div class="form-actions"><button class="button button-primary" type="submit">确认并提交评分</button></div></form>';
    } else {
      form = '<div class="empty-state">当前队伍正在答题，等待裁判开放评分。</div>';
    }
    body = '<section class="card"><div class="card-header"><div><h2>当前队伍</h2></div><span class="status-tag">第 ' + state.group_no + " / 12 队</span></div><div class=\"card-body\"><h1>" +
      escapeHtml(team.name) + '</h1><p class="small-note">' + memberNames + "</p>" + form + "</div></section>";
  } else {
    body = '<section class="card"><div class="card-header"><div><h2>评分状态</h2><p>第五环节开放时，页面会自动显示当前队伍。</p></div></div><div class="card-body"><div class="empty-state">当前不在第五环节评分时段。你仍可查看当前赛程和队伍成绩。</div>' +
      scoreTable(currentState.teams, state.current_phase) + "</div></section>";
  }
  document.getElementById("main-content").innerHTML =
    pageHeading("评委工作台", "第五环节由裁判开放评分后，填写并确认四项分数。", "") +
    phaseStrip(state) + statusBanner(state) + body;
  const form = document.getElementById("judge-form");
  if (form) form.addEventListener("submit", async function (event) {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const payload = { team_id: team.id, attempt_no: state.attempt_no, confirm: true };
    ["professional", "standard", "communication", "stage_presence"].forEach(function (key) {
      payload[key] = form.elements.namedItem(key).valueAsNumber;
    });
    submit.disabled = true;
    try {
      const result = await api("/api/judge/score", { method: "POST", body: JSON.stringify(payload) });
      showToast("已确认评分，综合分 " + scoreText(result.weighted), "success");
      form.querySelectorAll("input,button").forEach(function (node) { node.disabled = true; });
      await refreshState();
    } catch (error) {
      submit.disabled = false;
      showToast(error.message, "error");
    }
  });
}

function scoreInput(id, label) {
  return '<div class="score-entry"><label for="' + id + '">' + label +
    '</label><input id="' + id + '" name="' + id + '" type="number" min="0" max="100" step="0.1" required></div>';
}

function updateProjectionGridLayout() {
  const grid = document.querySelector(".projection-score-grid");
  if (!grid) return;
  const count = grid.children.length;
  const width = grid.clientWidth;
  const height = grid.clientHeight;
  if (!count || !width || !height) return;
  const gap = parseFloat(getComputedStyle(grid).columnGap) || 8;
  const maxByWidth = Math.max(1, Math.floor((width + gap) / (228 + gap)));
  const preferred = count >= 24 ? 6 : count >= 17 ? 5 : count >= 9 ? 4 : Math.ceil(Math.sqrt(count));
  const maxRows = Math.max(1, Math.floor((height + gap) / (52 + gap)));
  const neededForHeight = Math.ceil(count / maxRows);
  const columns = Math.max(1, Math.min(count, maxByWidth, Math.max(preferred, neededForHeight)));
  grid.style.setProperty("--projection-columns", String(columns));
}

function bindProjectionGridLayoutEvents() {
  if (window.__projectionGridLayoutEventsBound) return;
  window.__projectionGridLayoutEventsBound = true;
  window.addEventListener("resize", updateProjectionGridLayout);
  document.addEventListener("fullscreenchange", updateProjectionGridLayout);
}

function projectionDrawMarkup(draw) {
  if (!draw || !draw.groups || !draw.groups.length) return "";
  const isOrder = draw.phase === 3;
  let drawIndex = 0;
  const groupMarkup = draw.groups.map(function (group) {
    const teams = group.teams.map(function (team, index) {
      const revealIndex = drawIndex++;
      const label = isOrder ? "上场序号 " + String(team.order_no).padStart(2, "0")
        : "入组顺位 " + String(team.group_position).padStart(2, "0");
      return '<li class="projection-draw-team" style="--draw-index:' + revealIndex + ';animation-delay:' + Math.min(revealIndex * 24, 1500) + 'ms"><span>' + label +
        '</span><strong>' + escapeHtml(team.name) + "</strong></li>";
    }).join("");
    return '<article class="projection-draw-group"><header><strong>第 ' + group.group_no +
      ' 组</strong><span>' + group.teams.length + ' 队</span></header><ol>' + teams + "</ol></article>";
  }).join("");
  const title = isOrder ? "第三环节 · 24 队随机上场顺序" : "第二环节 · 32 队电脑随机分组";
  const detail = isOrder ? "按抽取序号分为 3 组，每组 8 队" : "随机抽取分为 4 组，每组 8 队";
  return '<div class="projection-draw-overlay" role="status"><section class="projection-draw-board" aria-live="polite">' +
    '<header><span class="projection-draw-kicker">电脑随机抽取</span><h2>' + title + '</h2><p>' + detail +
    '</p></header><div class="projection-draw-groups" style="--draw-group-count:' + draw.groups.length + '">' +
    groupMarkup + '</div><p class="projection-draw-note">抽签结果已记录，裁判确认后开始下一环节。</p></section></div>';
}

function renderProjection() {
  const data = currentState;
  const state = data.state;
  const flowDetail = state.current_phase === 2
    ? "第 " + state.group_no + " / " + state.group_count + " 组 · 抢答第 " + Math.min(state.current_question_no, 10) + " / 10 题 · " + statusText(state.status)
    : "第 " + state.group_no + " / " + state.group_count + " 组 · " + statusText(state.status);
  const drawMarkup = projectionDrawMarkup(data.phase_draw);
  const liveAnswerMarkup = [2, 3, 4].includes(state.current_phase)
    ? '<div class="projection-live-status"><div><span>当前答题组</span><strong>第 ' + state.group_no + ' 组</strong></div>' +
      (state.current_phase === 2 ? '' : '<div><span>当前答题队伍</span><strong>' +
        (data.projection_focus_team ? escapeHtml(data.projection_focus_team.name) : '待指定') + '</strong></div>') + '</div>' : '';
  const performerMarkup = state.current_phase === 5 && data.active_team
    ? '<div class="projection-active-team"><span>' +
      (state.status === "running" ? (data.judge_scoring_open ? "当前评委评分队伍" : "正在表演") :
        state.status === "not_started" ? "即将上台" : "当前上场队伍") +
      '</span><strong>队伍 ' + String(data.active_team.team_no).padStart(2, "0") + ' · ' +
      escapeHtml(data.active_team.name) + '</strong></div>' : '';
  const replayTeam = data.active_replay?.scope === "team"
    ? (data.teams || []).find(function (team) { return Number(team.id) === Number(data.active_replay.team_id); }) : null;
  const replayMarkup = replayTeam
    ? '<div class="projection-replay-banner"><strong>单队重赛</strong><span>' + escapeHtml(replayTeam.name) + " · " +
      "第 " + data.active_replay.group_no + ' 组</span></div>' : "";
  document.getElementById("main-content").innerHTML =
    '<section class="projection-view"><header class="projection-header"><div><p class="eyebrow">SOUTHWEST REGIONAL COMPETITION</p><h1>' +
    escapeHtml(data.phase_name) + '</h1><p>' + escapeHtml(flowDetail) +
    '</p></div><div class="projection-meta"><span class="projection-score">' + data.total_teams +
    " 支队伍</span><span id=\"projection-countdown\" class=\"countdown-large\"></span></div></header>" +
    '<div class="projection-progress">' + phaseStrip(state) + "</div>" +
    liveAnswerMarkup + performerMarkup +
    (data.buzz_winner ? '<div class="projection-winner"><strong>抢答成功</strong><span>队伍 ' +
      String(data.buzz_winner.team_no).padStart(2, "0") + " · " + escapeHtml(data.buzz_winner.team_name) + " · " +
      escapeHtml(data.buzz_winner.player_name) + "</span></div>" : "") +
    replayMarkup +
    '<div id="projection-question" class="projection-question"></div><section class="projection-board"><header class="projection-board-header"><div><h2>实时队伍积分</h2><p>按当前成绩排序 · 淘汰队伍不显示</p></div><span>' +
    data.total_teams + " 支队伍</span></header><div class=\"projection-score-grid\">" + projectionTeamCards(data.teams, state.current_phase) +
    '</div></section>' + drawMarkup + '<button id="projection-fullscreen" class="projection-fullscreen" type="button" aria-label="进入全屏" aria-pressed="false" title="进入全屏">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M4 4l6 6m10-1V4h-5m5 0-6 6M4 15v5h5m-5 0 6-6m10 1v5h-5m5 0-6-6"/></svg></button></section>';
  tickCountdown("projection-countdown");
  bindProjectionFullscreen();
  bindProjectionGridLayoutEvents();
  window.requestAnimationFrame(updateProjectionGridLayout);
}

function projectionTeamCards(teams, phase) {
  const currentLabel = phase === 4 ? "复活赛分" : phase === 5 ? "情景得分" : "本环节";
  const totalLabel = phase === 5 ? "比赛总分" : phase === 4 ? "前三环节" : "前三环节累计";
  return teams.map(function (team, index) {
    const current = phase === 1 ? team.phase1 : phase === 2 ? team.phase2 : phase === 3 ? team.phase3 :
      phase === 4 ? team.phase4 : team.judge_average;
    const total = phase === 5 ? team.final_total : team.prelim_total;
    const members = (team.players || []).map(function (player) { return escapeHtml(player.name); }).join(" · ");
    const isEliminated = Boolean(team.eliminated);
    const statusText = isEliminated ? "淘汰" : team.qualification_status;
    const status = statusText
      ? '<span class="projection-team-status' + (isEliminated ? " is-eliminated" : "") + '">' + escapeHtml(statusText) + "</span>" : "";
    const scoreMarkup = phase === 1
      ? '<div class="projection-team-scores is-final"><div><span>队伍最终得分（三人平均）</span><strong' +
        (current == null ? ' class="score-pending"' : "") + ">" +
        (current == null ? "待录完三人分数" : scoreText(current)) + "</strong></div></div>"
      : '<div class="projection-team-scores"><div><span>' + currentLabel + '</span><strong>' + scoreText(current) +
        '</strong></div><div><span>' + totalLabel + '</span><strong>' + scoreText(total) + "</strong></div></div>";
    return '<article class="projection-team-card' + (index < 3 && !isEliminated ? " is-top-rank" : "") +
      (isEliminated ? " is-eliminated" : "") + '"><header class="projection-team-heading"><span class="projection-rank">' +
      String(index + 1).padStart(2, "0") + '</span><strong title="' + escapeHtml(team.name) + '">' + escapeHtml(team.name) + "</strong>" + status +
      '</header><p class="projection-member-names" title="' + members + '">' + (members || "选手信息待导入") +
      "</p>" + scoreMarkup + "</article>";
  }).join("");
}

function updateProjectionFullscreenButton() {
  const button = document.getElementById("projection-fullscreen");
  if (!button) return;
  const expanded = Boolean(document.fullscreenElement);
  const label = expanded ? "退出全屏" : "进入全屏";
  const path = expanded
    ? "M9 4v5H4m0-5 6 6m5-6v5h5m0-5-6 6M9 20v-5H4m0 5 6-6m5 6v-5h5m0 5-6-6"
    : "M4 9V4h5M4 4l6 6m10-1V4h-5m5 0-6 6M4 15v5h5m-5 0 6-6m10 1v5h-5m5 0-6-6";
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", String(expanded));
  button.title = label;
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>';
}

function bindProjectionFullscreen() {
  const button = document.getElementById("projection-fullscreen");
  if (!button) return;
  button.addEventListener("click", async function () {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) await document.documentElement.requestFullscreen();
      else throw new Error("当前浏览器不支持全屏");
    } catch (error) {
      showToast("浏览器未能切换全屏，请检查全屏权限。", "error");
    }
  });
  if (!window.projectionFullscreenBound) {
    document.addEventListener("fullscreenchange", updateProjectionFullscreenButton);
    window.projectionFullscreenBound = true;
  }
  updateProjectionFullscreenButton();
}

function renderSystem() {
  const playerAccountImport =
    '<section class="card section-spaced"><div class="card-header"><div><h2>批量导入选手登录账号</h2><p>先导入正式名单，再下载预填38支队伍和114个成员序号的模板。</p></div><button id="player-account-template" class="button button-secondary" type="button">下载选手账号模板</button></div><div class="card-body"><form id="player-account-import-form" class="inline-form"><div class="field full"><label for="player-account-file">选择已填写的账号 CSV 文件</label><input id="player-account-file" class="input" type="file" accept=".csv,text/csv" required></div><button class="button button-primary" type="submit">校验并导入114个选手账号</button></form><p class="small-note section-spaced">表头为队伍名称、成员序号、成员账号、账号密码。账号须为3至40位，密码须为8至128位。密码只保存哈希值，后台不能找回；请保留填写后的CSV，用于向各队分发账号密码。</p></div></section>';
  const content =
    '<section class="content-grid"><article class="card"><div class="card-header"><div><h2>创建账号</h2><p>开发者可创建裁判、评委、选手和投屏账号。</p></div></div><div class="card-body"><form id="account-form" class="form-grid"><div class="field"><label for="account-username">账号名</label><input id="account-username" class="input" minlength="3" maxlength="40" required></div><div class="field"><label for="account-password">初始密码</label><input id="account-password" class="input" type="password" minlength="8" required></div><div class="field full"><label for="account-role">角色</label><select id="account-role" class="select"><option value="referee">裁判</option><option value="judge">评委</option><option value="player">选手</option><option value="projection">投屏</option></select></div><div id="account-player-field" class="field full is-hidden"><label for="account-player">关联选手</label><select id="account-player" class="select"></select></div><div class="full form-actions"><button class="button button-primary" type="submit">创建账号</button></div></form><div class="toolbar section-spaced"><button id="provision-player-accounts" class="button button-secondary button-small" type="button">批量创建缺失的选手账号</button></div><div id="provision-result"></div></div></article>' +
    '<article class="card"><div class="card-header"><div><h2>账号列表</h2><p>显示账号、角色和选手关联，不显示密码。</p></div></div><div id="account-list" class="card-body"><p class="small-note">正在读取账号…</p></div></article></section>' +
    playerAccountImport +
    '<section class="card section-spaced"><div class="card-header"><div><h2>操作记录</h2><p>最近100条赛程和成绩操作。</p></div></div><div id="log-list" class="card-body"><p class="small-note">正在读取操作记录…</p></div></section>';
  document.getElementById("main-content").innerHTML = pageHeading("账号与操作记录", "本地开发测试账号与正式账号分别管理。", "") +
    '<section class="card"><div class="card-header"><div><h2>本地测试账号</h2><p>仅开发环境自动创建，正式部署不会使用这些默认账号。</p></div></div><div class="card-body"><div class="warning-box">测试密码统一为 demo123!。新标签页单独登录，登录令牌只保存在当前标签页 sessionStorage。</div><p class="small-note section-spaced">评委：judge01至judge30；选手：player001至player114；裁判：referee；投屏：screen。</p></div></section>' +
    content;
  const accountUsernameInput = document.getElementById("account-username");
  accountUsernameInput.pattern = "[!-~]{3,40}";
  accountUsernameInput.title = "账号仅支持英文、数字和符号";
  const accountPasswordInput = document.getElementById("account-password");
  accountPasswordInput.pattern = "[!-~]{8,128}";
  accountPasswordInput.maxLength = 128;
  accountPasswordInput.title = "密码仅支持英文、数字和符号";
  bindAsciiCredentialInput(accountUsernameInput);
  bindAsciiCredentialInput(accountPasswordInput);
  const playerAccountNote = document.querySelector("#player-account-import-form").parentElement.querySelector(".small-note");
  playerAccountNote.textContent += "账号和密码只支持英文、数字及符号，不支持中文或空格。";
  loadSystemData();
  const templateButton = document.getElementById("player-account-template");
  templateButton.addEventListener("click", async function () {
    const button = this;
    button.disabled = true;
    try {
      const response = await fetch("/api/accounts/player-template", {
        headers: { Authorization: "Bearer " + token },
        cache: "no-store"
      });
      if (!response.ok) {
        let payload = {};
        try { payload = await response.json(); } catch (error) {}
        if (response.status === 401 && token) clearCurrentSession();
        throw new Error(payload.detail || "模板下载失败，请稍后重试");
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = "队伍选手账号模板.csv";
      link.click();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast("选手账号模板已下载", "success");
    } catch (error) { showToast(error.message, "error"); }
    finally { button.disabled = false; }
  });
  const playerAccountForm = document.getElementById("player-account-import-form");
  playerAccountForm.addEventListener("submit", async function (event) {
    event.preventDefault();
    const file = document.getElementById("player-account-file").files[0];
    if (!file) return;
    const button = playerAccountForm.querySelector('button[type="submit"]');
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = "正在校验并导入…";
    try {
      const result = await api("/api/accounts/import-players", {
        method: "POST",
        body: JSON.stringify({ csv: await readCsvFileText(file) })
      });
      playerAccountForm.reset();
      await loadSystemData();
      showToast("账号导入完成：新增" + result.created + "个，更新" + result.updated + "个", "success");
    } catch (error) { showToast(error.message, "error"); }
    finally { button.disabled = false; button.textContent = originalText; }
  });
  document.getElementById("provision-player-accounts").addEventListener("click", async function () {
    const button = this;
    button.disabled = true;
    button.textContent = "正在创建账号…";
    try {
      const result = await api("/api/accounts/provision-players", { method: "POST" });
      if (!result.credentials.length) {
        document.getElementById("provision-result").innerHTML = '<p class="small-note section-spaced">114名选手都已有账号，没有新增。</p>';
      } else {
        const csvEscape = function (value) { return '"' + String(value == null ? "" : value).replace(/"/g, '""') + '"'; };
        const header = ["队伍名称", "成员序号", "成员账号", "账号密码"];
        const csv = [header].concat(result.credentials.map(function (item) {
          return [item.team_name, item.member_no, item.username, item.password];
        })).map(function (row) { return row.map(csvEscape).join(","); }).join("\r\n");
        const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
        const rows = result.credentials.map(function (item) {
          return "<tr><td>" + escapeHtml(item.team_name) + " · 成员" + item.member_no + "</td><td>" +
            escapeHtml(item.username) + "</td><td>" + escapeHtml(item.password) + "</td></tr>";
        }).join("");
        document.getElementById("provision-result").innerHTML = '<div class="success-box section-spaced">新建 ' + result.created +
          ' 个选手账号。初始密码只在本次显示，请立即保存。</div><p class="section-spaced"><a class="button button-secondary button-small" href="' +
          url + '" download="选手账号初始凭据.csv">下载账号凭据 CSV</a></p><div class="table-wrap"><table><thead><tr><th>队伍与成员序号</th><th>成员账号</th><th>账号密码</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
      }
      await loadSystemData();
      showToast("选手账号处理完成", "success");
    } catch (error) { showToast(error.message, "error"); }
    finally { button.disabled = false; button.textContent = "批量创建缺失的选手账号"; }
  });
  const roleSelect = document.getElementById("account-role");
  roleSelect.addEventListener("change", async function () {
    const playerField = document.getElementById("account-player-field");
    playerField.classList.toggle("is-hidden", this.value !== "player");
    if (this.value === "player") {
      const result = await api("/api/players");
      document.getElementById("account-player").innerHTML = result.players.map(function (player) {
        return '<option value="' + player.id + '">' + escapeHtml(player.team_name) + " · " + escapeHtml(player.name) + "</option>";
      }).join("");
    }
  });
  document.getElementById("account-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    const payload = {
      username: document.getElementById("account-username").value,
      password: document.getElementById("account-password").value,
      role: roleSelect.value
    };
    if (payload.role === "player") payload.player_id = Number(document.getElementById("account-player").value);
    try {
      await api("/api/accounts", { method: "POST", body: JSON.stringify(payload) });
      this.reset();
      document.getElementById("account-player-field").classList.add("is-hidden");
      await loadSystemData();
      showToast("账号已创建", "success");
    } catch (error) { showToast(error.message, "error"); }
  });
}

async function loadSystemData() {
  try {
    const accounts = await api("/api/accounts");
    const rows = accounts.accounts.map(function (account) {
      const team = account.team_name
        ? escapeHtml(account.team_name) + " · 成员" + account.member_no + " · " + escapeHtml(account.player_name || "") : "—";
      return "<tr><td>" + escapeHtml(account.username) + "</td><td>" + escapeHtml(ROLE_LABELS[account.role] || account.role) +
        "</td><td>" + team + "</td><td>" + (account.enabled ? "启用" : "停用") + "</td></tr>";
    }).join("");
    document.getElementById("account-list").innerHTML = '<div class="table-wrap"><table><thead><tr><th>账号</th><th>角色</th><th>关联队员</th><th>状态</th></tr></thead><tbody>' +
      rows + "</tbody></table></div>";
    const logs = await api("/api/logs");
    document.getElementById("log-list").innerHTML = logs.logs.length
      ? '<div class="log-list">' + logs.logs.map(function (entry) {
        return '<div class="log-item"><strong>' + escapeHtml(entry.action) + '</strong><p>' +
          escapeHtml(entry.username || "系统") + " · " + escapeHtml(entry.details) +
          '</p><small>' + new Date(entry.created_at * 1000).toLocaleString("zh-CN") + "</small></div>";
      }).join("") + "</div>"
      : '<div class="empty-state">暂无操作记录</div>';
  } catch (error) { showToast(error.message, "error"); }
}

function bindAsciiCredentialInput(input) {
  if (!input || input.dataset.asciiOnlyBound === "true") return;
  input.dataset.asciiOnlyBound = "true";
  input.addEventListener("input", function (event) {
    const field = event.currentTarget;
    field.value = field.value.replace(/[^\x21-\x7e]/g, "");
  });
}

function bindGlobalEvents() {
  document.getElementById("login-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    const errorNode = document.getElementById("login-error");
    errorNode.textContent = "";
    try {
      await login(document.getElementById("username").value, document.getElementById("password").value);
    } catch (error) {
      errorNode.textContent = error.message;
    }
  });
  bindAsciiCredentialInput(document.getElementById("username"));
  bindAsciiCredentialInput(document.getElementById("password"));
  document.querySelectorAll("[data-user]").forEach(function (button) {
    button.addEventListener("click", function () {
      document.getElementById("username").value = button.dataset.user;
      document.getElementById("password").value = DEMO_PASSWORD;
      document.getElementById("username").focus();
    });
  });
  document.getElementById("logout-button").addEventListener("click", logout);
  document.getElementById("top-logout-button").addEventListener("click", logout);
  document.getElementById("player-test-player").addEventListener("change", async function (event) {
    const select = event.currentTarget;
    const playerId = Number(select.value);
    if (!playerId) return;
    select.disabled = true;
    try {
      const result = await api("/api/player-test/select", {
        method: "POST",
        body: JSON.stringify({ player_id: playerId })
      });
      currentUser = result.user;
      await refreshState();
      const player = result.player;
      showToast("当前身份：队伍" + String(player.team_no).padStart(2, "0") + " · 成员" + player.member_no + " " + player.name, "success");
    } catch (error) {
      select.value = currentUser && currentUser.selected_player_id ? String(currentUser.selected_player_id) : "";
      showToast(error.message, "error");
    } finally {
      select.disabled = false;
    }
  });
}

async function boot() {
  if (location.protocol === "file:" || !document.getElementById("app-styles").sheet) return;
  document.getElementById("launch-help").hidden = true;
  bindGlobalEvents();
  if (!token) {
    showLogin();
    api("/api/config").then(function (config) {
      document.getElementById("demo-access").classList.toggle("is-hidden", !config.demo_accounts);
    }).catch(function () {});
    return;
  }
  try {
    const result = await api("/api/me");
    currentUser = result.user;
    showConsole();
    if (currentUser.role === "player_test") await loadPlayerTestRoster();
    await refreshState();
    connectSocket();
  } catch (error) {
    clearCurrentSession();
  }
}

boot();
