#!/usr/bin/env python3
"""P3 tests: gates state machine, three-state routing, queue failure policy,
idempotency, resume. Fake generation client, temp DBs, no network/account."""
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "p1"))
sys.path.insert(0, str(ROOT / "p2"))
from orchestrator import GateError, Orchestrator          # noqa: E402
from prompt_library import PromptLibrary, normalize_entry  # noqa: E402

PASS = []


def check(name, cond, detail=""):
    PASS.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'} {name} {detail}")
    assert cond, name


class FakeClient:
    """Scripted adapter stand-in. plan: shot marker in prompt -> list of
    submit outcomes: 'ok' or error category. Poll completes immediately
    unless poll_plan says failed:<category>."""

    def __init__(self, plan=None, poll_plan=None):
        self.plan = plan or {}
        self.poll_plan = poll_plan or {}
        self.submits = []          # (idempotency_key, prompt)
        self.tasks = {}
        self._n = 0

    def submit(self, params, key):
        self.submits.append((key, params["prompt"]))
        for marker, outcomes in self.plan.items():
            if marker in params["prompt"] and outcomes:
                outcome = outcomes.pop(0)
                if outcome != "ok":
                    status = {"auth_expired": 401, "quota_exhausted": 429,
                              "protocol_error": 502,
                              "content_rejected": 422}[outcome]
                    return status, {"error": {"message": f"fake {outcome}"},
                                    "x_error_category": outcome}
        self._n += 1
        task_id = f"vid_fake{self._n}"
        self.tasks[task_id] = params["prompt"]
        return 200, {"id": task_id, "status": "queued"}

    def poll(self, task_id):
        prompt = self.tasks.get(task_id, "")
        for marker, outcome in self.poll_plan.items():
            if marker in prompt:
                cat = outcome.split(":", 1)[1]
                return 200, {"id": task_id, "status": "failed",
                             "error": {"message": f"fake poll {cat}"},
                             "x_error_category": cat}
        return 200, {"id": task_id, "status": "completed", "progress": 100}

    def content(self, task_id):
        # unique bytes per task so asset dedupe doesn't collapse shots
        return 200, b"\x00\x00\x00\x18ftypisom" + task_id.encode()


def make_env(tmp):
    lib = PromptLibrary(Path(tmp) / "prompts.db")
    entries = [
        {"title": "纪实写实·纯提示词夜景10秒", "category": "纪实写实",
         "tags": "真人 夜", "aspect": "9:16", "duration": "10秒",
         "prompt": "纯提示词模板正文", "note": "来源测试。原提示词。"},
        {"title": "剧情短剧·需参考图定妆8秒", "category": "剧情短剧",
         "tags": "真人 定妆", "aspect": "9:16", "duration": "8秒",
         "prompt": "需参考图模板正文", "note": "来源测试。", "needsRef": True},
        {"title": "纪实写实·可选参考自拍10秒", "category": "纪实写实",
         "tags": "真人 自拍", "aspect": "9:16", "duration": "10秒",
         "prompt": "可选参考模板正文",
         "note": "来源测试。图片先生成只是可选建议，博主没有投喂。"},
    ]
    lib.import_records([normalize_entry(e, "self_built") for e in entries])
    orch = Orchestrator(Path(tmp) / "orch.db", Path(tmp) / "prompts.db",
                        Path(tmp) / "assets")
    return orch, lib


def approve_all(orch, pid, ep=1):
    for gate in ("script", "look", "storyboard", "release"):
        orch.approve_gate(pid, ep, gate, "test")


def main():
    tmp = tempfile.mkdtemp(prefix="p3-test-")
    orch, lib = make_env(tmp)
    pure = lib.search("纯提示词夜景")[0]
    required = lib.search("需参考图定妆")[0]
    optional = lib.search("可选参考自拍")[0]
    check("三态条目就绪", (pure["ref_requirement"], required["ref_requirement"],
                           optional["ref_requirement"]) == ("none", "required", "optional"))

    # --- breakdown + binding + three-state routing ---
    view = orch.create_project("平安夜，女生在便利店门口捧着平安果等人")
    pid = view["project"]["id"]
    shots = view["shots"]
    check("拆剧本 3场6镜头", len(view["scenes"]) == 3 and len(shots) == 6,
          f"scenes={len(view['scenes'])} shots={len(shots)}")
    check("provider 如实标注非LLM", view["project"]["provider"] == "rule-template-mock")

    s_pure = orch.bind_prompt(shots[0]["id"], pure["id"])
    check("纯提示词直接 ready", s_pure["status"] == "ready")
    s_blocked = orch.bind_prompt(shots[3]["id"], required["id"], character_name="")
    check("必须参考图缺资产 blocked 且说明原因",
          s_blocked["status"] == "blocked" and "必须参考图" in s_blocked["blocked_reason"],
          s_blocked["blocked_reason"])
    s_opt = orch.bind_prompt(shots[5]["id"], optional["id"])
    check("可选参考无资产也 ready（按纯提示词）", s_opt["status"] == "ready")
    s_bad = orch.bind_ref_asset(shots[0]["id"], "asset_should_not_bind")
    check("纯提示词绑参考图被 blocked 拒绝", s_bad["status"] == "blocked"
          and "纯提示词" in s_bad["blocked_reason"])
    orch.bind_ref_asset(shots[0]["id"], "")  # unbind -> ready again
    check("解绑后恢复 ready", orch.refresh_shot_state(shots[0]["id"])["status"] == "ready")

    # --- gates state machine ---
    try:
        orch.run_queue(pid, 1, FakeClient())
        check("未过门不能生成", False)
    except GateError as e:
        check("未过门不能生成", "未过确认门" in str(e))
    try:
        orch.approve_gate(pid, 1, "release")
        check("跳门批准被拒", False)
    except GateError as e:
        check("跳门批准被拒", "顺序" in str(e))
    orch.approve_gate(pid, 1, "script", "定版")
    try:
        orch.approve_gate(pid, 1, "look")
        check("无定妆锁定不能批准定妆门", False)
    except GateError as e:
        check("无定妆锁定不能批准定妆门", "定妆" in str(e))
    lib.lock_look("小满", "asset_look_v1", costume="米白羽绒服")
    orch.approve_gate(pid, 1, "look")
    try:
        orch.approve_gate(pid, 1, "storyboard")
        check("有未绑定镜头不能批准分镜门", False)
    except GateError as e:
        check("有未绑定镜头不能批准分镜门", "未绑定" in str(e))
    for s in shots:
        if not orch.get_shot(s["id"])["prompt_id"]:
            orch.bind_prompt(s["id"], pure["id"])
    orch.reject_gate(pid, 1, "storyboard", "第2场节奏慢")
    try:
        orch.approve_gate(pid, 1, "storyboard")
        check("驳回后直接批准被拒（须重提）", False)
    except GateError:
        check("驳回后直接批准被拒（须重提）", True)
    orch.resubmit_gate(pid, 1, "storyboard", "已改")
    orch.approve_gate(pid, 1, "storyboard")
    orch.approve_gate(pid, 1, "release")
    try:
        orch.reject_gate(pid, 1, "release")
        check("已批准门不可再驳回", False)
    except GateError:
        check("已批准门不可再驳回", True)
    check("四道门全批准", orch.gates_approved(pid, 1))

    # --- batch run with one blocked shot, then unblock ---
    client = FakeClient()
    summary = orch.run_queue(pid, 1, client)
    check("批量生成 5 完成 1 blocked",
          len(summary["completed"]) == 5 and len(summary["blocked"]) == 1,
          str(summary["progress"]))
    keys = [k for k, _ in client.submits]
    check("每镜头独立幂等键", len(keys) == len(set(keys)) == 5)
    done_shot = orch.get_shot(summary["completed"][0])
    asset = orch.assets.get(done_shot["asset_id"])
    check("资产回写并关联镜头", asset and asset["params"]["shot_id"] == done_shot["id"])
    entry = lib.get(pure["id"])
    check("提示词条目测试回写", entry["tested"] == 1 and entry["test_asset_id"])
    orch.bind_ref_asset(shots[3]["id"], "asset_ref_for_blocked")
    check("补绑定后 blocked 放行", orch.get_shot(shots[3]["id"])["status"] == "ready")
    summary2 = orch.run_queue(pid, 1, client)
    check("补跑只生成放行镜头、已完成不重复提交",
          summary2["completed"] == [shots[3]["id"]]
          and len(summary2["skipped_completed"]) == 5
          and len(client.submits) == 6)
    check("进度汇总 6/6", orch.progress(pid)["completed"] == 6)

    # --- continuation reuses look + bindings ---
    cont = orch.append_episode(pid, "第二天清晨，两人在便利店分吃平安果")
    ep2_shots = orch.shots(pid, 2)
    check("续写新集 2 镜头", cont["episode"] == 2 and len(ep2_shots) == 2)
    check("续写复用提示词绑定", len(cont["reused_bindings"]) == 2
          and all(s["prompt_id"] for s in ep2_shots))
    check("续写镜头绑定定妆锁定版快照",
          all(s["look_version_id"] for s in ep2_shots))
    approve_all(orch, pid, ep=2)
    s3 = orch.run_queue(pid, 2, FakeClient())
    check("续写集生成完成", len(s3["completed"]) == 2
          and orch.progress(pid)["total_shots"] == 8)

    # --- failure policy (fresh project per scenario) ---
    def fresh_project():
        tmp_n = tempfile.mkdtemp(prefix="p3-fail-")
        o, l = make_env(tmp_n)
        pure_n = l.search("纯提示词夜景")[0]
        v = o.create_project("平安夜，女生在便利店门口捧着平安果等人")
        l.lock_look("小满", "asset_look_v1")
        for s in v["shots"]:
            o.bind_prompt(s["id"], pure_n["id"])
        approve_all(o, v["project"]["id"])
        return o, v

    # auth_expired stops queue, remaining untouched, shot back to ready
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(plan={"路灯下": ["auth_expired"]})
    summary = orch2.run_queue(pid2, 1, client)
    check("auth_expired 停队列", summary["stopped"]["category"] == "auth_expired"
          and len(client.submits) == 1)
    check("停队列后其余镜头未提交、首镜头回 ready",
          orch2.progress(pid2)["completed"] == 0
          and orch2.get_shot(view2["shots"][0]["id"])["status"] == "ready")
    check("项目队列状态记录 stopped_auth_expired",
          orch2.get_project(pid2)["queue_state"] == "stopped_auth_expired")

    # quota likewise, completed shots before it are kept
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(plan={"咬了咬下唇": ["quota_exhausted"]})
    summary = orch2.run_queue(pid2, 1, client)
    check("quota_exhausted 停队列且已完成保留",
          summary["stopped"]["category"] == "quota_exhausted"
          and orch2.progress(pid2)["completed"] == 1
          and len(client.submits) == 2)

    # protocol_error retries with same idempotency key, then succeeds
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(plan={"货架通道": ["protocol_error", "protocol_error", "ok"]})
    summary = orch2.run_queue(pid2, 1, client)
    proto_keys = [k for k, p in client.submits if "货架通道" in p]
    check("protocol_error 同幂等键重试后成功",
          len(proto_keys) == 3 and len(set(proto_keys)) == 1
          and orch2.progress(pid2)["completed"] == 6)

    # protocol_error beyond retry cap -> failed, queue continues, manual retry
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(plan={"独白式": ["protocol_error"] * 5})
    summary = orch2.run_queue(pid2, 1, client)
    failed = [s for s in orch2.shots(pid2) if s["status"] == "failed"]
    check("protocol_error 超重试上限标 failed 不停队列",
          len(failed) == 1 and summary["stopped"] is None
          and orch2.progress(pid2)["completed"] == 5)
    orch2.retry_shot(failed[0]["id"])
    check("failed 镜头可显式重试回 ready",
          orch2.get_shot(failed[0]["id"])["status"] == "ready")
    orch2.run_queue(pid2, 1, FakeClient())
    check("重试后完成", orch2.progress(pid2)["completed"] == 6)

    # content_rejected -> needs_prompt_fix -> fix -> completes
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(plan={"独白式": ["content_rejected"]})
    summary = orch2.run_queue(pid2, 1, client)
    fix_shot = [s for s in orch2.shots(pid2) if s["status"] == "needs_prompt_fix"]
    check("content_rejected 标待改提示词",
          len(fix_shot) == 1 and summary["needs_prompt_fix"] == [fix_shot[0]["id"]]
          and orch2.progress(pid2)["completed"] == 5)
    orch2.fix_prompt(fix_shot[0]["id"], "改写后的安全提示词：便利店里轻声说话")
    orch2.run_queue(pid2, 1, FakeClient())
    check("改提示词后生成完成", orch2.get_shot(fix_shot[0]["id"])["status"] == "completed")

    # poll-side failure classification (async failed like real upstream)
    orch2, view2 = fresh_project(); pid2 = view2["project"]["id"]
    client = FakeClient(poll_plan={"递过去": "failed:quota_exhausted"})
    summary = orch2.run_queue(pid2, 1, client)
    check("轮询 failed 的 quota 同样停队列",
          summary["stopped"] and summary["stopped"]["category"] == "quota_exhausted"
          and orch2.progress(pid2)["completed"] == 4)

    # --- resume after restart: submitted shot polled, not resubmitted ---
    tmp3 = tempfile.mkdtemp(prefix="p3-test3-")
    orch3, lib3 = make_env(tmp3)
    pure3 = lib3.search("纯提示词夜景")[0]
    view3 = orch3.create_project("平安夜，女生在便利店门口捧着平安果等人")
    pid3 = view3["project"]["id"]
    lib3.lock_look("小满", "asset_look_v1")
    for s in view3["shots"]:
        orch3.bind_prompt(s["id"], pure3["id"])
    approve_all(orch3, pid3)
    first = view3["shots"][0]
    orch3._set_shot(first["id"], status="submitted", task_id="vid_preexisting",
                    idempotency_key="p3-preexisting")
    client = FakeClient()
    client.tasks["vid_preexisting"] = first["description"]
    orch3b = Orchestrator(Path(tmp3) / "orch.db", Path(tmp3) / "prompts.db",
                          Path(tmp3) / "assets")  # simulate process restart
    summary = orch3b.run_queue(pid3, 1, client)
    check("断点续跑：已提交镜头只轮询不重复提交",
          orch3b.get_shot(first["id"])["status"] == "completed"
          and all("路灯下" not in p for _, p in client.submits)
          and len(client.submits) == 5)
    check("续跑后全集完成", orch3b.progress(pid3)["completed"] == 6)

    print(f"\n{sum(1 for _, ok in PASS if ok)}/{len(PASS)} passed")


if __name__ == "__main__":
    main()
