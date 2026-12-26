# SPDX-License-Identifier: Apache-2.0
"""Exercise the production Hosted Projects dialogs against in-memory API fixtures.

Run with Python Playwright and its Chromium browser. Set CHROMIUM_EXECUTABLE_PATH
to select a locally installed browser. Use --screenshots DIR to keep captures.
"""

import argparse
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

PANEL = Path(__file__).resolve().parents[2] / "apps" / "lobby-web" / "panel"
ORIGIN = "http://127.0.0.1:8106"
HTML = """<!doctype html><html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/panel/styles.css">
</head><body class="hosted-mode p39-role-panel">
<div id="p41-hosted-panel-root" class="p39-hosted-shell"></div>
<script type="module" src="/driver.js"></script></body></html>"""
DRIVER = """
import * as view from '/panel/hosted-projects-view.js';
const root = document.getElementById('p41-hosted-panel-root');
const model = {
  base: '/fixture/', session: 'synthetic',
  agents: [
    {agent_id: 'agent-a', display_name: 'Alba'},
    {agent_id: 'agent-b', display_name: 'Belen'},
    {agent_id: 'agent-c', display_name: 'Carsten'},
    {display_name: 'Not configured'},
  ],
  projectContextItems: [
    {item_id: 'one', title: 'Planning notes', revision: 2, rights_classification: 'owned_permitted'},
    {item_id: 'two', title: 'Review notes', revision: 4, rights_classification: 'owned_permitted'},
  ],
};
window.calls = [];
window.results = [];
const success = result => window.results.push(result);
const request = async (path, session, signal, body, method) => {
  window.calls.push({path, body, method});
  if (path.endsWith('/projects')) return {project: {project_id: 'demo', ...body}};
  if (path.endsWith('/dispatch')) return {outbox: {...body.node, operation_id: 'op_demo'}};
  if (path.endsWith('/preview')) return {manifest: {
    dataset_digest: 'digest-' + body.selected_item_ids.join('-'),
    row_counts: {total: body.selected_item_ids.length}, split_counts: {train: 1}, exclusions: [],
  }};
  if (path.endsWith('/grants')) return {grant: {grant_id: 'local-approval'}};
  if (path.endsWith('/compile')) {
    if (window.rejectNext) {
      window.rejectNext = false;
      throw Object.assign(new Error('Preview out of date'), {status: 409});
    }
    return {manifest: {dataset_id: 'dataset-id', dataset_digest: body.expected_dataset_digest}};
  }
  throw Error(path);
};
window.create = () => view.openNewProjectDialog(root, model, request, success);
window.dispatch = () => view.openDispatchProjectUnitDialog(root, model, window.results[0], request, success);
window.dataset = () => view.openCreateProjectDatasetDialog(root, model, window.results[0], request, success);
window.ready = true;
"""


def serve(route):
    url = route.request.url
    if url == ORIGIN + "/panel/":
        policy = "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'"
        return route.fulfill(content_type="text/html", body=HTML, headers={"Content-Security-Policy": policy})
    if url == ORIGIN + "/driver.js":
        return route.fulfill(content_type="application/javascript", body=DRIVER)
    for filename, mime in [("styles.css", "text/css"), ("hosted-projects-view.js", "application/javascript")]:
        if url == ORIGIN + "/panel/" + filename:
            return route.fulfill(content_type=mime, path=PANEL / filename)
    return route.fulfill(status=204)


def check(browser, width, height, screenshots):
    page = browser.new_page(viewport={"width": width, "height": height})
    page.set_default_timeout(5000)
    page.route("**/*", serve)
    errors = []
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(ORIGIN + "/panel/")
    page.wait_for_function("window.ready === true")
    locate = page.locator

    def layout(name):
        client, scroll, document = page.eval_on_selector(
            "dialog", "d => [d.clientWidth, d.scrollWidth, document.documentElement.scrollWidth]"
        )
        page.screenshot(path=screenshots / f"hosted-{name}-{width}.png")
        assert scroll <= client + 1 and document <= width, (name, width, client, scroll, document)

    page.evaluate("window.create()")
    roster = locate("[name=roster]")
    assert roster.count() == 3
    locate("[name=name]").fill("Operator guide")
    locate("[name=goal]").fill("Prepare a simple introduction")
    roster.nth(0).check()
    roster.nth(1).check()
    boss = locate("[name=boss]")
    boss.select_option("agent-b")
    roster.nth(1).uncheck()
    assert boss.input_value() == ""
    roster.nth(1).check()
    boss.select_option("agent-b")
    layout("create")
    submit = locate("[type=submit]")
    submit.click()
    page.wait_for_function("window.results.length === 1")
    project = page.evaluate("window.results[0]")
    assert project["selected_roster_ids"] == ["agent-a", "agent-b"]
    assert project["boss_agent_id"] == "agent-b"

    page.evaluate("window.dispatch()")
    assert locate("[name=assignee_agent_id] option").count() == 2
    reviewer = locate("[name=reviewer_agent_id]")
    assert reviewer.locator("option[value=agent-a]").evaluate("el => el.disabled")
    reviewer.select_option("agent-b")
    locate("[name=assignee_agent_id]").select_option("agent-b")
    assert reviewer.input_value() == ""
    reviewer.select_option("agent-a")
    locate("[name=work_unit_id]").fill("summary")
    locate("[name=title]").fill("Prepare summary")
    layout("dispatch")
    submit.click()
    page.wait_for_function("window.results.length === 2")
    node = page.evaluate("window.calls.at(-1).body.node")
    assert node["assignee_agent_id"] == "agent-b" and node["reviewer_agent_id"] == "agent-a"

    page.evaluate("window.dataset()")
    preview = locate("[data-forge-preview-btn]")
    consent = locate("[name=grant_curate]")
    assert preview.is_disabled() and consent.is_disabled() and submit.is_disabled()
    locate("[name=source]").nth(0).check()
    preview.click()
    assert consent.is_enabled() and submit.is_disabled() and not consent.is_checked()
    consent.check()
    assert submit.is_enabled()
    locate("[name=source]").nth(1).check()
    assert consent.is_disabled() and not consent.is_checked() and submit.is_disabled()
    preview.click()
    consent.check()
    layout("dataset")
    page.evaluate("window.rejectNext = true")
    submit.click()
    assert consent.is_disabled() and not consent.is_checked() and submit.is_disabled()
    assert "out of date" in locate("[data-dialog-err]").inner_text()
    preview.click()
    consent.check()
    submit.click()
    page.wait_for_function("window.results.length === 3")
    calls = page.evaluate("window.calls")
    assert [c["path"].split("/")[-1] for c in calls] == [
        "projects", "dispatch", "preview", "preview", "grants", "compile", "preview", "grants", "compile",
    ]
    assert calls[-3]["body"] == {"selected_item_ids": ["one", "two"]}
    assert calls[-2]["body"] == {"purpose": "project:dataset_curate", "actor_kind": "human"}
    assert calls[-1]["body"] == {
        "curate_grant_id": "local-approval",
        "selected_item_ids": ["one", "two"],
        "expected_dataset_digest": "digest-one-two",
    }
    assert all(c["method"] == "POST" for c in calls)
    assert not errors, errors
    page.close()
    print(f"PASS {width}x{height} — project creation, dispatch, preview, fresh consent and stale compile recovery")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="hosted-projects-") as temp, sync_playwright() as playwright:
        screenshots = args.screenshots or Path(temp)
        screenshots.mkdir(parents=True, exist_ok=True)
        browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE_PATH"))
        try:
            for width, height in [(1440, 900), (390, 844), (320, 844)]:
                check(browser, width, height, screenshots)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
