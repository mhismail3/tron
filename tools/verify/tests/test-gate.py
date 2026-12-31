#!/usr/bin/env python3
"""The gate updates main only after every check passes inside its deadline, and refuses everything else; its context lint refuses rule text naming a missing skill or saying one rule in two layers."""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import gate  # noqa: E402
import context_lint  # noqa: E402
import review_trailer  # noqa: E402


def git(cwd: Path, *arguments: str) -> str:
    return subprocess.run(['git', *arguments], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


class GateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.scratch = Path(tempfile.mkdtemp(prefix='gate-test-'))
        self.remote = self.scratch / 'remote.git'
        git(self.scratch, 'init', '--quiet', '--bare', '--initial-branch=main', str(self.remote))
        self.work = self.scratch / 'work'
        git(self.scratch, 'clone', '--quiet', str(self.remote), str(self.work))
        for key, value in (('user.email', 'gate@test.invalid'), ('user.name', 'gate')):
            git(self.work, 'config', key, value)
        self.commit('base')
        git(self.work, 'push', '--quiet', 'origin', 'HEAD:main')
        git(self.work, 'checkout', '--quiet', '-b', 'change')
        self.tip = self.commit('change')

    def tearDown(self) -> None:
        subprocess.run(['rm', '-rf', str(self.scratch)], check=True)

    def commit(self, name: str) -> str:
        (self.work / name).write_text(name)
        git(self.work, 'add', name)
        git(self.work, 'commit', '--quiet', '-m', name)
        return git(self.work, 'rev-parse', 'HEAD')

    def main(self) -> str:
        return git(self.remote, 'rev-parse', 'main')

    def admit(self, checks, deadline: float = 20, **options) -> int:
        with redirect_stdout(io.StringIO()):
            return gate.Gate(self.work, deadline).admit(checks, **options)

    def skipping(self, seconds: float):
        skipped = []

        def sleep(interval: float) -> None:
            time.sleep(interval)
            skipped[:] = [seconds]
        clock = SimpleNamespace(monotonic=lambda: time.monotonic() + sum(skipped), sleep=sleep, strftime=time.strftime)
        return mock.patch.object(gate, 'time', clock)

    def run_steps(self, *commands: list[str]):
        return lambda g, tree, base, merged: g.parallel([(f's{i}', c, tree) for i, c in enumerate(commands)], None)

    def test_passing_checks_merge_the_change_onto_main(self) -> None:
        before = self.main()
        self.assertEqual(self.admit(self.run_steps(['true'], ['true'])), 0)
        self.assertEqual(git(self.remote, 'rev-parse', 'main^1'), before)
        self.assertEqual(git(self.remote, 'rev-parse', 'main^2'), self.tip)

    def test_a_failing_check_refuses_and_leaves_main(self) -> None:
        before = self.main()
        self.assertEqual(self.admit(self.run_steps(['true'], ['false'])), 1)
        self.assertEqual(self.main(), before)

    def test_a_step_is_bounded_only_by_the_end_to_end_deadline(self) -> None:
        before = self.main()
        with self.skipping(48):
            g = gate.Gate(self.work)
            with redirect_stdout(io.StringIO()):
                self.assertEqual(g.admit(self.run_steps(['sleep', '0.5'])), 0)
        self.assertGreater(g.steps[0]['seconds'], 47)
        self.assertEqual(git(self.remote, 'rev-parse', 'main^1'), before)

    def test_the_end_to_end_deadline_refuses(self) -> None:
        before = self.main()
        began = time.monotonic()
        with self.skipping(60):
            self.assertEqual(self.admit(self.run_steps(['sleep', '30']), deadline=gate.DEADLINE), 1)
        self.assertLess(time.monotonic() - began, 10)
        self.assertEqual(self.main(), before)

    def test_uncommitted_work_is_refused_before_any_check(self) -> None:
        (self.work / 'loose').write_text('x')
        ran = []
        self.assertEqual(self.admit(lambda *_: ran.append(1)), 1)
        self.assertEqual(ran, [])

    def test_check_mode_runs_checks_without_updating_main(self) -> None:
        before = self.main()
        self.assertEqual(self.admit(self.run_steps(['true']), push='check'), 0)
        self.assertEqual(self.main(), before)

    def test_pre_push_refuses_a_main_update_that_is_not_based_on_main(self) -> None:
        git(self.work, 'checkout', '--quiet', 'main')
        self.commit('other')
        git(self.work, 'push', '--quiet', 'origin', 'HEAD:main')
        self.assertEqual(self.admit(self.run_steps(['true']), tip=self.tip, push='pre-push'), 1)

    def test_a_second_gate_on_the_same_clone_refuses_while_one_runs(self) -> None:
        before = self.main()
        common = Path(git(self.work, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
        other = self.scratch / 'linked'
        git(self.work, 'worktree', 'add', '--quiet', '--detach', str(other), self.tip)
        held = []

        def nested(g, tree, base, merged):
            with redirect_stdout(io.StringIO()):
                held.append(gate.Gate(other, 20).admit(self.run_steps(['true'])))
            held.append((common / 'tron-gate.lock').read_text())
        self.assertEqual(self.admit(nested), 0)
        self.assertEqual(held[0], 1)
        self.assertIn(f'pid {os.getpid()} in {self.work}', held[1])
        self.assertEqual(git(self.remote, 'rev-parse', 'main^1'), before)
        self.assertEqual(self.admit(self.run_steps(['true']), tip=self.tip, push='check'), 0, 'the lock is released after a gate ends')

    def hook(self, lines: str, environment: dict | None = None) -> tuple[int, list]:
        ran = []
        with mock.patch.dict(os.environ, environment or {}), mock.patch('sys.stdin', io.StringIO(lines)), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = gate.main(['--pre-push', 'origin'], gate=lambda *a: ran.append(a[3]), root=self.work)
        return code, ran

    def test_pre_push_ignores_other_refs_and_refuses_main_deletion_or_several_updates(self) -> None:
        zero = '0' * 40
        self.assertEqual(self.hook(f'refs/heads/change {self.tip} refs/heads/change {zero}\n'), (0, []))
        self.assertEqual(self.hook(f'(delete) {zero} refs/heads/main {self.main()}\n'), (1, []))
        twice = f'refs/heads/a {self.tip} refs/heads/main {zero}\n' * 2
        self.assertEqual(self.hook(twice), (1, []))

    def test_pre_push_skips_only_the_exact_commit_the_gate_checked(self) -> None:
        line = f'refs/heads/change {self.tip} refs/heads/main {self.main()}\n'
        self.assertEqual(self.hook(line, {gate.TOKEN: self.tip}), (0, []))
        self.assertEqual(self.hook(line, {gate.TOKEN: 'f' * 40})[1], [self.tip], 'another token runs the checks')

    def test_pre_push_from_a_linked_worktree_checks_the_pushed_commit_not_the_hook_gitdir(self) -> None:
        git(self.work, 'merge', '--quiet', 'main')
        tip = git(self.work, 'rev-parse', 'HEAD')
        other = self.scratch / 'other'
        git(self.scratch, 'init', '--quiet', str(other))
        before = git(self.work, 'symbolic-ref', 'HEAD')
        code, ran = self.hook(f'refs/heads/change {tip} refs/heads/main {self.main()}\n',
                              {'GIT_DIR': str(other / '.git'), 'GIT_WORK_TREE': str(other)})
        self.assertEqual((code, ran), (0, [tip]))
        self.assertEqual(git(self.work, 'symbolic-ref', 'HEAD'), before)

    def test_reuse_requires_matching_merged_lockfile_and_browser_entry(self) -> None:
        root, tree = self.scratch / 'root', self.scratch / 'tree'
        modules = root / 'packages/gateway/node_modules'
        entrypoint = 'dist/extensions/agent-browser/index.js'
        browser = modules / 'pi-agent-browser-native' / entrypoint
        browser.parent.mkdir(parents=True)
        (tree / 'tools/verify').mkdir(parents=True)
        (tree / 'tools/verify/gate.py').write_text("GATEWAY_TESTS = ['src/merged.test.ts']\nPROCESS_TESTS = []\n")
        (tree / 'packages/gateway/src').mkdir(parents=True)
        (tree / 'packages/gateway/src/merged.test.ts').touch()
        entry = {'version': '1.6.0-tron.1', 'resolved': 'file:pi.tgz'}
        (tree / 'packages/gateway/package-lock.json').write_text(json.dumps(
            {'packages': {'': {}, 'node_modules/pi': {**entry, 'integrity': 'sha512-new'}}}))
        node = str(self.scratch / 'bin/node')
        (tree / 'packages/gateway/pi-agent-browser-native-patch.json').write_text(json.dumps(
            {'installedSha256': {entrypoint: hashlib.sha256(b'current').hexdigest()}}))
        for integrity, content, reinstalled in (('sha512-new', None, True), ('sha512-new', b'stale', True),
                                                ('sha512-old', b'current', True), ('sha512-new', b'current', False)):
            if content is not None:
                browser.write_bytes(content)
            (modules / '.package-lock.json').write_text(json.dumps(
                {'packages': {'node_modules/pi': {**entry, 'integrity': integrity}}}))
            ran = mock.Mock(root=root, cleanup=[], steps=[])
            ran.run.return_value = subprocess.CompletedProcess([], 0, node + '\n', '')
            with redirect_stdout(io.StringIO()):
                gate.checks(ran, tree, 'base', 'merged')
            for path in ran.cleanup:
                self.addCleanup(shutil.rmtree, path)
            npm = [call for call in ran.run.call_args_list if call.args[0][1:2] == ['ci']]
            self.assertEqual([(call.args[0][0], call.kwargs['cwd']) for call in npm],
                             [(str(self.scratch / 'bin/npm'), tree / 'packages/gateway')] if reinstalled else [])
            self.assertEqual((tree / 'packages/gateway/node_modules').is_symlink(), not reinstalled)
            ran.parallel.assert_called_once()
            self.assertIn('src/merged.test.ts', dict((name, command) for name, command, _ in ran.parallel.call_args.args[0])['gateway'])

    def test_the_tron_entry_point_passes_its_arguments_to_the_gate(self) -> None:
        result = subprocess.run([str(Path(__file__).resolve().parents[3] / 'scripts/tron'), 'gate', '--nope'],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual((result.returncode, result.stderr.strip()), (2, 'usage: scripts/tron gate [--check]'))


class ContextLintTests(unittest.TestCase):
    RULE = "Read the decision list before you post, and keep working while the maintainer answers it."

    def tree(self, core: str, tool: str) -> Path:
        root = Path(tempfile.mkdtemp(prefix='context-lint-'))
        self.addCleanup(shutil.rmtree, root)
        for path, text in (('AGENTS.md', 'Charter.\n'), ('packages/gateway/src/admin/context-seed.json', '{"skills/host-resources/SKILL.md": ""}'),
                           ('packages/gateway/src/modules/home/tron-home-extension.ts', 'export const H = "Home rules text here.";\n'),
                           ('packages/gateway/src/modules/home/home-task-actions.ts', 'export const T = "Home task text here.";\n'),
                           ('packages/gateway/src/kernel/delegation/task-worker-extension.ts', 'export const W = 1;\n'),
                           ('packages/gateway/src/kernel/tasks/task-operations.ts', 'export const D = 1;\n'),
                           ('packages/gateway/src/modules/home/home-request-policy.ts', 'export const P = 1;\n'),
                           ('packages/gateway/src/kernel/host/tron-context.ts', f'export const C = "{core}";\n'),
                           ('packages/gateway/src/workspace/tron-core-extension.ts', 'export const E = 1;\n'),
                           ('packages/gateway/src/modules/x/tool.ts', f'pi.registerTool({{ label: "Notify", annotations: {{ openWorldHint: false }}, description: "{tool}" }});\n')):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(text)
        (root / '.agents/skills/tron-ios').mkdir(parents=True)
        (root / 'tools/verify').mkdir(parents=True)
        (root / 'tools/verify/context-lint-baseline.json').write_text('[]')
        (root / 'tools/verify/context-budgets.json').write_text(json.dumps(context_lint.sizes(context_lint.layers(root), root)))
        return root

    def test_distinct_rules_and_known_skills_pass(self) -> None:
        self.assertEqual(context_lint.problems(self.tree('Read the host-resources skill before heavy work starts on this machine.',
                                                         'Opens a card with options and a recommendation for later review.')), [])

    def test_a_missing_skill_and_one_rule_in_two_layers_refuse(self) -> None:
        found = context_lint.problems(self.tree(f'Read the resource-stewardship skill first. {self.RULE}', self.RULE))
        self.assertEqual(len(found), 2)
        self.assertIn('names the resource-stewardship skill, which does not exist', found[0])
        self.assertIn('one rule in two layers', found[1])

    def test_text_over_or_under_its_budget_or_without_one_refuses(self) -> None:
        root = self.tree('Read the host-resources skill before heavy work starts on this machine.', 'Opens a card for later review.')
        core = root / 'packages/gateway/src/kernel/host/tron-context.ts'
        core.write_text(core.read_text().replace('machine.', 'machine, and only then.'))
        tool = root / 'packages/gateway/src/modules/x/tool.ts'
        tool.write_text(tool.read_text().replace('for later review', 'later'))
        (root / 'packages/gateway/src/modules/x/new.ts').write_text('pi.registerTool({ description: "A new tool with its own text." });\n')
        with redirect_stdout(io.StringIO()):
            found = ' '.join(context_lint.problems(root))
        for expected in ('over its budget', 'under its budget', 'with no budget'):
            self.assertIn(expected, found)

    def test_prose_in_code_and_personal_markers_refuse(self) -> None:
        root = self.tree('Read the host-resources skill before heavy work starts on this machine.', 'Opens a card so his phone shows it later.')
        (root / 'packages/gateway/src/modules/x/guided.ts').write_text('const t = { promptGuidelines: ["Brief", "Do the thing first."], instructions: [`Mind\\n\n  the gap.`] };\n'
                                                                      'const ok = { promptGuidelines: definition.promptGuidelines, instructions: [base, ...extra] };\n'
                                                                      'interface I { instructions: string; }\nconst later = "A sentence with spaces.";\n'
                                                                      'const c = { instructions: "Do" + " the thing.", n: 1 };\nconst u = { promptGuidelines: ["Do\\\\u0020it."] };\n')
        (root / 'packages/gateway/src/admin/context-seed.json').write_text('{"skills/host-resources/SKILL.md": "", "core.md": "See #2476 and dc-0123abcd."}')
        with redirect_stdout(io.StringIO()):
            found = context_lint.problems(root)
        self.assertEqual(sorted(problem.split(': ', 1)[1][:28] for problem in found if 'budget' not in problem),
                         ['"#2476" in model-visible tex', '"dc-0123abcd" in model-visib', '"his" in model-visible text;',
                          'instructions holds literal p', 'instructions holds literal p', 'promptGuidelines holds liter', 'promptGuidelines holds liter'])

    def test_a_nested_template_literal_counts_in_full(self) -> None:
        sentence = 'A long model-visible sentence that the lint should count here.'
        self.assertEqual(context_lint.size(Path('tool.ts'), f'export const f = (x: boolean) => `${{x ? `{sentence}` : ""}}`;\n'), len(sentence))

    def test_profile_notes_stating_agent_rules_are_listed(self) -> None:
        root = Path(tempfile.mkdtemp(prefix='context-profile-'))
        self.addCleanup(shutil.rmtree, root)
        note = lambda id_, title, retired=False, supersedes=None: {'kind': 'note', 'id': id_, 'relations': [{'type': 'supersedes', 'recordId': supersedes}] if supersedes else [],
                                                                    'content': {'title': title, **({'retired': True} if retired else {})}}
        profile = root / 'Profile.json'
        profile.write_text(json.dumps({'sections': {'engineering': {'notes': [note('a', 'Workers clean up their own build artifacts.'),
            note('b', 'Home approves golden updates itself.', retired=True), note('d', 'Workers may run three simulators.'),
            note('e', 'One heavy job per host.', supersedes='d')]}, 'resources': {'notes': [note('c', 'The Mac mini has 16 GB.')]}}}))
        self.assertEqual(context_lint.profile_rules(profile), ['a: Workers clean up their own build artifacts.'])

    def test_the_baseline_cannot_grow_past_the_base(self) -> None:
        root = self.tree('Opens a plain card for the next weekly review.', 'Lists the open items in the queue for today.')
        git(root, 'init', '--quiet')
        for key, value in (('user.email', 'gate@test.invalid'), ('user.name', 'gate')):
            git(root, 'config', key, value)
        git(root, 'add', '-A')
        git(root, 'commit', '--quiet', '-m', 'base')
        (root / 'tools/verify/context-lint-baseline.json').write_text(json.dumps(['a | b']))
        found = context_lint.problems(root, 'HEAD')
        self.assertTrue(any('grew past HEAD' in problem for problem in found))


class TestReviewTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix='test-review-'))
        self.addCleanup(shutil.rmtree, self.root)
        git(self.root, 'init', '--quiet', '--initial-branch=main')
        for key, value in (('user.email', 'gate@test.invalid'), ('user.name', 'gate')):
            git(self.root, 'config', key, value)
        self.base = self.commit('code.ts', 'base')
        git(self.root, 'checkout', '--quiet', '-b', 'change')

    def commit(self, path: str, text: str, *trailers: str) -> str:
        (self.root / path).write_text(text)
        git(self.root, 'add', path)
        git(self.root, 'commit', '--quiet', '-m', text, *[part for trailer in trailers for part in ('--trailer', trailer)])
        return git(self.root, 'rev-parse', 'HEAD')

    def merged(self) -> str:
        tip = git(self.root, 'rev-parse', 'HEAD')
        git(self.root, 'checkout', '--quiet', '--detach', self.base)
        git(self.root, 'merge', '--quiet', '--no-ff', '--no-edit', tip)
        return 'HEAD'

    def test_code_without_tests_needs_no_review(self) -> None:
        self.commit('code.ts', 'changed')
        self.assertEqual(review_trailer.problems(self.root, self.base, self.merged()), [])

    def test_a_test_change_needs_an_accept_of_a_change_commit_whose_tests_match_the_tip(self) -> None:
        reviewed = self.commit('guard.test.ts', 'one')
        self.assertTrue(review_trailer.problems(self.root, self.base))
        self.commit('code.ts', 'later code', f'Test-review: ACCEPT {self.base[:12]} by base')
        self.assertTrue(review_trailer.problems(self.root, self.base), 'a commit outside the change is not a review of it')
        self.commit('code.ts', 'verdict', f'Test-review: REJECT {reviewed[:12]} by reviewer')
        self.assertTrue(review_trailer.problems(self.root, self.base))
        self.commit('code.ts', 'accepted', f'Test-review: ACCEPT {reviewed[:12]} by reviewer')
        self.assertEqual(review_trailer.problems(self.root, self.base, self.merged()), [])

    def test_editing_a_test_after_its_accept_refuses(self) -> None:
        reviewed = self.commit('test-thing.py', 'one')
        self.commit('code.ts', 'accepted', f'Test-review: ACCEPT {reviewed} by reviewer')
        self.commit('test-thing.py', 'loosened')
        self.assertTrue(review_trailer.problems(self.root, self.base, self.merged()))


if __name__ == '__main__':
    unittest.main()
