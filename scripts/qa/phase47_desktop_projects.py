# SPDX-License-Identifier: Apache-2.0
"""Chromium integration tests for the real Workbench view with a synthetic local API.

Install Workbench dev dependencies, Python Playwright and Chromium. Set CHROMIUM_EXECUTABLE_PATH
to override the executable. No network, provider or installed-device acceptance.
"""
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

UI = Path(__file__).resolve().parents[2] / "apps/workbench-ui"
ARCHIVE = '{"dataset_id":"fixture","files":{"example":"✓"}}\n'
DIGEST = hashlib.sha256(ARCHIVE.encode()).hexdigest()
COMPILE = {
    "dataset_id": "fixture", "dataset_digest": "b" * 64, "row_counts": {"total": 3},
    "available": True,
    "split_counts": {"train": 2, "validation": 0, "held_out": 1}, "exclusions": [],
}
AGENT = "local-test-agent"
PROJECTS = [{
    "project_id": pid, "name": f"Project {pid}", "goal": f"Goal {pid}",
    "limits": {"maxActiveWorkers": 4}, "status": "active", "revision": 2,
    "selected_roster_ids": [AGENT], "root_thread_id": "thread-" + pid,
} for pid in ("A", "B")]


def build(path):
    (path / "index.html").write_text(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        '<main id="test"></main><script type="module" src="/main.tsx"></script>', encoding="utf8")
    (path / "fixture.css").write_text('@import "../src/styles.css"; @source "../src";', encoding="utf8")
    (path / "main.tsx").write_text("""
import { createRoot } from 'react-dom/client';
import { ProjectsWorkspaceView } from '../src/views/ProjectsWorkspaceView';
import '@fontsource/inter/400.css';
import '@fontsource/inter/600.css';
import './fixture.css';
createRoot(document.querySelector('#test')!).render(<ProjectsWorkspaceView workspace={null} />);
""", encoding="utf8")
    subprocess.run(["node", "--input-type=module", "-e", """
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
await build({root:process.argv[1],configFile:false,plugins:[react(),tailwindcss()],logLevel:'error'});
""", str(path)], cwd=UI, check=True)


def run(browser, dist, width, height):
    page = browser.new_page(viewport={"width": width, "height": height})
    errors, posts, held = [], [], []
    flags = {"hold": False, "fail": False, "bad_digest": False, "withdrawn": False}
    page.set_default_timeout(5000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("console", lambda msg: errors.append(msg.text)
            if msg.type == "error" and "503" not in msg.text else None)
    page.on("dialog", lambda dialog: dialog.accept())

    def serve(route):
        path = urlparse(route.request.url).path
        if not path.startswith("/api/"):
            return route.fulfill(path=dist / (path[1:] or "index.html"),
                                 headers={"Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'"})
        if route.request.method == "POST":
            posts.append((path, route.request.post_data_json))
        pid = "B" if "/B/" in path or "thread-B" in path else "A"
        project = PROJECTS[int(pid == "B")]
        if path.endswith("/projects"):
            data = {"projects": PROJECTS}
        elif path.endswith("/board"):
            if flags["fail"]:
                return route.fulfill(status=503, json={"error": "Offline for test"})
            data = {"project": project, "rootThread": {"threadId": "thread-" + pid},
                    "childThreads": [], "completionReadiness": {"ready": False}, "requests": [], "outbox": []}
            if pid == "B":
                data["childThreads"] = [{"threadId": "child", "messages": [
                    {"id": "old", "content": "Superseded draft"}, {"id": "new", "content": "Current specialist draft"}]}]
                data["outbox"] = [{"operation_id": "task", "child_thread_id": "child", "work_unit_id": "intro",
                                   "assignee_agent_id": AGENT, "reviewer_agent_id": "reviewer",
                                   "deliverable_kind": "docs_text", "assignment_revision": 3,
                                   "billing_mode": "free_local", "estimated_cost_usd": 0,
                                   "runtime_session_id": "run-1", "status": "in_review",
                                   "evidence": {"artifact_refs": ["thread:child#new"], "summary": "Ready",
                                                "output_digest": "d" * 64}}]
            if pid == "B" and flags["hold"]:
                held.append((route, data))
                return
        elif path.endswith("/task/review"):
            data = {"ok": True}
        elif path.endswith("/turns"):
            data = {"turns": [{"id": "1", "role": "user", "content": "Private " + pid, "createdAt": "2026-12-01"}]}
        elif path.endswith("/context"):
            assert "catalog=1" in route.request.url
            next_page = "offset=25" in route.request.url
            data = {"catalog_revision": "catalog-" + pid, "next_offset": None if next_page else 25,
                    "total_accessible": 2, "items": [{"item_id": pid + str(i), "title": f"{pid} source {i}", "content": "Local only",
                               "tier": "reviewed_knowledge", "content_sha256": "c" * 64, "revision": 1,
                               "rights_classification": "owned_permitted"} for i in ([2] if next_page else [1])]}
        elif path.endswith("/grants"):
            manifest = {**COMPILE, "available": False} if flags["withdrawn"] else COMPILE
            data = {"grant": {"grant_id": "g"}, "grants": [], "generations": [], "manifests": [manifest],
                    "hardware": {"supportedBackends": ["cpu_sft"]}}
        elif path.endswith("/preview") or path.endswith("/compile"):
            data = {"manifest": COMPILE}
        elif path.endswith("/export"):
            data = {"archive_json": ARCHIVE, "archive_digest": "bad" if flags["bad_digest"] else DIGEST,
                    "archive_filename": "export.json"}
        elif path.endswith("/agents"):
            data = {"items": [{"id": AGENT, "name": "Test agent"}]}
        else:
            errors.append(path)
            return route.abort()
        return route.fulfill(json={"ok": True, **data})

    page.route("**/*", serve)
    page.goto("http://127.0.0.1:49000/")
    board = page.get_by_role("region", name="Active project workspace")
    expect(board).to_contain_text("Private A")
    expect(page.get_by_test_id("desktop-projects-workspace")).to_have_css("display", "grid")
    page.get_by_role("tab", name="Root Thread").focus()
    page.keyboard.press("End")
    expect(page.get_by_test_id("desktop-project-context-tab")).to_be_focused()
    page.keyboard.press("Home")
    page.get_by_label("Message Project Root Thread").fill("Do not forward this draft")
    page.get_by_test_id("desktop-project-context-tab").click()
    page.get_by_placeholder("Decision or rule title").fill("Private note")
    flags["hold"] = True
    page.get_by_test_id("desktop-project-item-B").click()
    expect(board).not_to_contain_text("A source 1")
    for _ in range(50):
        if held:
            break
        page.wait_for_timeout(20)
    assert held, "The delayed board request was never made"
    page.get_by_test_id("desktop-project-item-A").click()
    expect(board).to_contain_text("Private A")
    flags["hold"] = False
    route, data = held.pop()
    route.fulfill(json=data)
    page.wait_for_timeout(100)
    expect(board).to_contain_text("Private A")
    page.get_by_test_id("desktop-project-item-B").click()
    expect(board).to_contain_text("Private B")
    expect(page.get_by_label("Message Project Root Thread")).to_have_value("")
    page.get_by_role("tab", name="Tasks & Outbox", exact=False).click()
    expect(board).to_contain_text("Current specialist draft")
    expect(board).not_to_contain_text("Superseded draft")
    expect(page.get_by_role("button", name="Accept reviewed draft")).to_have_count(0)
    page.get_by_role("button", name="Run independent review").click()
    expect(page.get_by_role("button", name="Run independent review")).to_be_enabled()
    assert posts[-1][0].endswith("/B/outbox/task/review")
    assert posts[-1][1] == {"confirmed": True, "expected_assignment_revision": 3, "output_digest": "d" * 64}
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    page.get_by_test_id("desktop-project-context-tab").click()
    expect(page.get_by_placeholder("Decision or rule title")).to_have_value("")
    preview = page.get_by_role("button", name="Run Redacted Preview")
    compile_button = page.get_by_role("button", name="Compile Immutable Dataset")
    consent = page.get_by_role("checkbox", name=re.compile("I authorize creating"))
    expect(preview).to_be_disabled()
    expect(compile_button).to_be_disabled()
    page.get_by_label("Include B source 1 in dataset preview").check()
    preview.click()
    consent.check()
    page.get_by_role("button", name="Load more sources").click()
    page.get_by_label("Include B source 2 in dataset preview").check()
    expect(consent).not_to_be_checked()
    expect(compile_button).to_be_disabled()
    preview.click()
    consent.check()
    compile_button.click()
    expect(consent).not_to_be_checked()
    assert posts[-1][1] == {"curate_grant_id": "g", "selected_item_ids": ["B1", "B2"],
                            "expected_dataset_digest": COMPILE["dataset_digest"]}, posts
    assert all("/B/" in url for url, _ in posts)
    export = page.get_by_role("button", name="Export private archive")
    train = page.get_by_role("button", name="Train locally")
    page.get_by_label("Local training target").select_option(AGENT)
    expect(train).to_be_enabled()
    with page.expect_download() as download:
        export.click()
    assert download.value.path().read_bytes() == ARCHIVE.encode()
    flags["bad_digest"] = True
    export.click()
    expect(page.get_by_role("alert")).to_contain_text("integrity check failed")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    flags["fail"] = True
    page.get_by_label("Refresh projects").click()
    expect(board).to_contain_text("Project unavailable")
    expect(board).not_to_contain_text("B source 1")
    flags["fail"] = False
    flags["withdrawn"] = True
    page.get_by_label("Refresh projects").click()
    expect(board).to_contain_text("B source 1")
    expect(board).to_contain_text("Dataset unavailable")
    page.get_by_label("Local training target").select_option(AGENT)
    expect(export).to_be_disabled()
    expect(train).to_be_disabled()
    assert not errors, errors
    page.close()
    print(f"PASS {width}x{height} | isolation, stale response, drafts, consent, exact export, integrity refusal, recovery")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=UI) as tmp, sync_playwright() as driver:
        build(Path(tmp))
        chrome = driver.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE_PATH"))
        try:
            for viewport in [(1440, 900), (960, 640), (390, 844), (320, 640), (720, 450), (2560, 1440)]:
                run(chrome, Path(tmp) / "dist", *viewport)
        finally:
            chrome.close()
