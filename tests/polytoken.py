import collections
import json
import os
import stat
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

MANIFEST = json.loads(Path(sys.argv.pop(1)).read_text())


class PolytokenModuleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.directory = self.home / ".config/polytoken"
        self.directory.mkdir(parents=True)
        self.config = self.directory / "config.yaml"
        self.binary = self.home / ".local/bin/polytoken"

    def activate(self, name="configured", dry_run=False, success=True):
        script = self.home / "activation"
        script.write_text(
            Path(MANIFEST["scripts"][name])
            .read_text()
            .replace("/@POLYTOKEN_TEST_HOME@", str(self.home))
        )
        script.chmod(0o755)
        env = {key: value for key, value in os.environ.items() if key != "DRY_RUN"}
        env["HOME"] = str(self.home)
        if dry_run:
            env["DRY_RUN"] = "1"
        result = subprocess.run(
            [str(script)], env=env, capture_output=True, text=True, check=False
        )
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def read_config(self, path=None):
        result = subprocess.run(
            ["jaq", "--from", "yaml", ".", str(path or self.config)],
            check=True,
            capture_output=True,
            text=True,
        )
        return json.loads(result.stdout)

    def test_fresh_config_is_writable_regular_private_file(self):
        self.activate()
        self.assertFalse(self.config.is_symlink())
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertEqual(self.read_config(), MANIFEST["declared"])

    def test_comment_publisher_preserves_existing_trust(self):
        other = {"plugin_name": "other", "issuer": "https://example.org", "identity": "other"}
        self.config.write_text(json.dumps({"plugin_trust": {"trusted_publishers": [other]}}))
        self.activate("desktop")
        self.activate("desktop")
        trust = self.read_config()["plugin_trust"]
        self.assertFalse(trust.get("allow_unsigned_local", False))
        existing, publisher = trust["trusted_publishers"]
        self.assertEqual(existing, other)
        self.assertEqual(publisher["plugin_name"], "comment")
        self.assertEqual(publisher["issuer"], "https://token.actions.githubusercontent.com")
        self.assertTrue(publisher["identity"].endswith("/vsix.yml@refs/heads/main"))
        self.activate("unsigned")
        trust = self.read_config()["plugin_trust"]
        self.assertTrue(trust["allow_unsigned_local"])
        self.assertEqual(trust["trusted_publishers"], [existing, publisher])

    def test_acp_subagent_refreshes_models_without_replacing_other_providers(self):
        catalogue = self.home / "agy.yaml"
        catalogue.write_text(
            'providers:\n  acp-bridge: {url: "http://127.0.0.1:8743/v1", auth: {type: static_key}}\n'
            'modelgroups: {agy: "agy/test"}\n'
            'models:\n  agy/test: {provider: acp-bridge, context_window: 1048576}\n'
        )
        self.config.write_text(
            'modelgroups: {claude: "claude/old", custom: personal}\n'
            'models:\n  personal: {provider: other}\n  claude/old: {provider: acp-bridge}\n'
            '  fixture: {enabled: true}\n  agy/test: {provider: acp-bridge, reasoning: {levels: [stale]}}\n'
        )
        token = self.home / ".local/share/polytoken/acp-subagent/token"
        self.activate("subagent", dry_run=True)
        self.assertFalse(token.exists())
        self.activate("subagent")
        value = token.read_text()
        self.assertEqual(len(value), 64)
        self.assertEqual(stat.S_IMODE(token.stat().st_mode), 0o600)
        self.activate("subagent")
        self.assertEqual(token.read_text(), value)
        self.assertNotIn(value, self.config.read_text())
        config = self.read_config()
        self.assertIn("cat", config["providers"]["acp-bridge"]["auth"]["key"])
        self.assertEqual(set(config["models"]), {"personal", "fixture", "agy/test"})
        self.assertTrue(config["models"]["fixture"]["enabled"])
        self.assertNotIn("reasoning", config["models"]["agy/test"])
        self.assertEqual(config["modelgroups"], {"agy": "agy/test(low)", "custom": "personal"})
        self.assertTrue(config["plugin_trust"]["allow_unsigned_local"])
        self.assertEqual((self.home / "installed").read_text().splitlines(), [str(self.home / "some project")] * 2)
        catalogue.write_text("broken: [")
        self.activate("subagent", success=False)
        self.assertEqual(self.read_config(), config)

    def test_server_install_waits_for_first_connection_and_is_idempotent(self):
        self.activate("server")
        self.assertFalse((self.home / ".vscode-server").exists())
        cli = self.home / ".vscode/cli/servers/Stable-test/server/bin/code-server"
        cli.parent.mkdir(parents=True)
        cli.write_text(
            "#!" + str(Path(sys.executable)) + "\n"
            "import os, pathlib, sys, zipfile, json\n"
            "data = pathlib.Path(os.environ['HOME']) / '.vscode-server'\n"
            "assert sys.argv[1:5] == ['--server-data-dir', str(data), '--extensions-dir', str(data / 'extensions')]\n"
            "data.mkdir(exist_ok=True)\n"
            "log = data / 'installed'\n"
            "if sys.argv[5] == '--install-extension':\n"
            "    with zipfile.ZipFile(sys.argv[6]) as vsix:\n"
            "        package = json.loads(vsix.read('extension/package.json'))\n"
            "        assert 'extension/native/polytoken.node' in vsix.namelist()\n"
            "    with log.open('a') as out:\n"
            "        print(package['publisher'] + '.' + package['name'] + '@' + package['version'], file=out)\n"
            "else:\n"
            "    print(log.read_text())\n"
        )
        cli.chmod(0o755)
        self.activate("server", dry_run=True)
        self.assertFalse((self.home / ".vscode-server").exists())
        self.activate("server")
        self.activate("server")
        self.assertEqual(len((self.home / ".vscode-server/installed").read_text().splitlines()), 1)

    def test_shared_servers_without_other_settings(self):
        self.config.write_text(
            json.dumps(
                {
                    "mcp_servers": {
                        "manual": {"transport": "stdio", "command": "keep"},
                        "remote": {
                            "transport": "http",
                            "url": "https://old.example.org",
                            "headers": {"X-Old": "stale"},
                        },
                        "local": {
                            "command": "old",
                            "args": ["old"],
                            "env": {"OLD": "stale"},
                        },
                    }
                }
            )
        )
        self.activate("sharedOnly")
        servers = self.read_config()["mcp_servers"]
        self.assertEqual(set(servers), {"local", "wrapped", "remote", "manual"})
        self.assertEqual(servers["manual"]["command"], "keep")
        self.assertEqual(
            servers["local"],
            {
                "transport": "stdio",
                "command": "example",
                "args": ["--format", "$$HOME", "$$(literal)"],
                "env": {"MODE": "test", "API_KEY": "${LOCAL_KEY}"},
            },
        )
        self.assertEqual(
            servers["remote"],
            {
                "transport": "http",
                "url": "https://example.org/mcp",
                "headers": {
                    "Authorization": "Bearer ${REMOTE_TOKEN}",
                    "X-Client": "polytoken",
                },
            },
        )
        wrapped = servers["wrapped"]
        self.assertEqual(wrapped["args"], [])
        self.assertEqual(wrapped["env"], {})
        token = self.home / "runtime-token"
        for value in ["first fixture", "rotated fixture"]:
            token.write_text(value)
            output = subprocess.check_output(
                [wrapped["command"]], cwd=self.home, text=True
            )
            self.assertEqual(output.strip(), value)
            self.assertNotIn(value, self.config.read_text())
        self.activate("sharedOnly")
        self.assertEqual(self.read_config()["mcp_servers"], servers)

    def test_petal_routes_and_bridges(self):
        petal = self.home / ".config/petal/config.toml"
        petal.parent.mkdir()
        petal.write_text(
            '[[accounts]]\nname = "other"\n'
            '[[accounts]]\nname = "polytoken"\nlabel = "keep"\n'
            '[[accounts.models]]\nid = "polytoken/retired"\n'
        )
        self.config.write_text(
            "mcp_servers:\n  acp:\n    args: [stale]\n  manual: {transport: stdio, command: keep}\n"
        )
        catalog = self.home / "catalogue.json"
        catalog.write_text('{"models":[{"name":"fixture/model"}]}')
        self.activate("integrated", dry_run=True)
        self.assertFalse(self.binary.exists())
        self.assertIn("retired", petal.read_text())
        self.activate("integrated")
        config = self.read_config()
        servers = config["mcp_servers"]
        self.assertIn("search", servers)
        for name in ("exa", "tavily"):
            self.assertNotIn(name, servers)
            self.assertTrue(
                config["integrations"]["search"]["providers"][name]["enabled"]
            )
        self.assertEqual(servers["manual"]["command"], "keep")
        self.assertEqual(
            servers["local"],
            {"transport": "http", "url": "https://example.org/explicit"},
        )
        agents = MANIFEST["agents"]
        adapter = agents["Polytoken"]["command"]
        self.assertTrue(os.access(adapter, os.X_OK))
        self.assertTrue(os.access(agents["Petal"]["command"], os.X_OK))
        self.assertEqual(agents["Petal"]["args"], ["--project-memory"])
        for name, flag in [("acp", "--remaining"), ("petal", "--server")]:
            self.assertNotIn("url", servers[name])
            self.assertEqual(servers[name]["command"], adapter)
            excluded = ["exa", "local", "search", "tavily"] if name == "acp" else []
            self.assertEqual(
                servers[name]["args"], ["--mcp-bridge", flag, "petal", *excluded]
            )
            self.assertEqual(servers[name]["pass_env"], ["POLYTOKEN_ACP_SOCKET"])
        doc = tomllib.loads(petal.read_text())
        self.assertEqual(doc["history"]["embeddings"]["model"], "test-embedding")
        other, account = doc["accounts"]
        self.assertEqual(other, {"name": "other"})
        self.assertEqual(account["label"], "keep")
        self.assertEqual(
            account["models"],
            [
                {"id": "polytoken/default", "command": [adapter]},
                {
                    "id": "polytoken/fixture/model",
                    "command": [adapter, "--model", "fixture/model"],
                },
            ],
        )
        self.activate("integrated")
        self.assertEqual(tomllib.loads(petal.read_text()), doc)
        catalog.write_text("invalid")
        self.activate("integrated", success=False)
        self.assertEqual(tomllib.loads(petal.read_text()), doc)
        catalog.write_text('{"models":[]}')
        petal.unlink()
        self.activate("integrated")
        self.assertEqual(
            tomllib.loads(petal.read_text())["accounts"],
            [
                {
                    "name": "polytoken",
                    "models": [{"id": "polytoken/default", "command": [adapter]}],
                }
            ],
        )

    def test_petal_lists_one_history_for_all_model_routes(self):
        names = [f"fixture/model-{i}" for i in range(60)]
        (self.home / "catalogue.json").write_text(
            json.dumps({"models": [{"name": name} for name in names]})
        )
        self.activate("integrated")
        env = {
            "HOME": str(self.home),
            "PATH": f"{self.binary.parent}:{os.environ['PATH']}",
        }
        with subprocess.Popen(
            [MANIFEST["petal"], "acp", "--account", "polytoken"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env=env,
        ) as proc:

            def request(method, **params):
                message = {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": method,
                    "params": params,
                }
                print(json.dumps(message), file=proc.stdin, flush=True)
                reply = json.loads(proc.stdout.readline())
                self.assertNotIn("error", reply)
                return reply["result"]

            request("initialize", protocolVersion=1, clientCapabilities={})
            options = request("session/options")["configOptions"][0]["options"]
            self.assertEqual(
                {o["value"] for o in options},
                {"polytoken/default", *("polytoken/" + name for name in names)},
            )
            page = request("session/list")
            self.assertEqual(len(page["sessions"]), 1)
            self.assertEqual(
                json.loads(page["sessions"][0]["sessionId"]),
                ["polytoken", "polytoken/default", "example"],
            )
            self.assertIsNone(page.get("nextCursor"))
            self.assertEqual((self.home / "history-requests").read_text(), "list\n")

    def test_nested_merge_and_manual_update_settings_survive(self):
        manual = {
            "tui": {"theme": "light", "alternate-screen": "never"},
            "daemon": {
                "discovery": {"extra_skills_dirs": ["/tmp/manual", "/tmp/repeated"]}
            },
            "updates": {"channel": "stable"},
        }
        self.config.write_text(json.dumps(manual))
        self.config.chmod(0o640)
        self.activate()
        merged = self.read_config()
        self.assertEqual(merged["tui"], {"theme": "dark", "alternate-screen": "never"})
        self.assertEqual(merged["updates"], manual["updates"])
        self.assertEqual(
            merged["daemon"]["discovery"]["extra_skills_dirs"],
            ["/tmp/manual", "/tmp/repeated", "/tmp/declared", "/tmp/repeated"],
        )
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o640)
        self.activate()
        self.assertEqual(self.read_config(), merged)

    def test_local_model_key_is_resolved_at_runtime_without_changing_defaults(self):
        routes = {"polytoken:default_model_full": ["primary", "fallback"]}
        self.config.write_text(json.dumps({"modelgroups": routes}))
        self.activate("localModels")
        merged = self.read_config()
        self.assertEqual(merged["modelgroups"], routes)
        key_file = self.home / ".config/local-models/unsloth.env"
        key_file.parent.mkdir()
        key_file.write_text("UNSLOTH_API_KEY=fixture-local-key\n")
        command = merged["providers"]["unsloth"]["auth"]["key"]
        self.assertTrue(merged["config_command_substitution"])
        self.assertTrue(command.startswith("$(") and command.endswith(")"))
        result = subprocess.run(
            [
                "bash",
                "-c",
                command[2:-1].replace("/@POLYTOKEN_TEST_HOME@", str(self.home)),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.stdout.strip(), "fixture-local-key")
        self.assertNotIn("fixture-local-key", self.config.read_text())
        self.activate("localModels")
        self.assertEqual(self.read_config(), merged)

    def test_edit_between_activations_is_preserved(self):
        self.activate()
        edited = self.read_config()
        edited["tui"]["alternate-screen"] = "never"
        edited["tui"]["theme"] = "light"
        edited["daemon"]["discovery"]["extra_skills_dirs"].insert(0, "/tmp/new-manual")
        self.config.write_text(json.dumps(edited))
        self.activate()
        merged = self.read_config()
        self.assertEqual(merged["tui"]["theme"], "dark")
        self.assertEqual(merged["tui"]["alternate-screen"], "never")
        self.assertEqual(
            merged["daemon"]["discovery"]["extra_skills_dirs"][0], "/tmp/new-manual"
        )

    def test_invalid_config_is_not_overwritten(self):
        for text in ["tui: [", "[]", "null", "tui: dark\n---\ntui: light\n"]:
            with self.subTest(text=text):
                self.config.write_text(text)
                self.activate(success=False)
                self.assertEqual(self.config.read_text(), text)
                self.assertFalse(self.binary.exists())

    def test_other_formats_fail_before_writing(self):
        for suffix in ["json", "json5", "toml", "yml"]:
            with self.subTest(suffix=suffix):
                other = self.directory / ("config." + suffix)
                other.write_text("manual config")
                self.activate(success=False)
                self.assertEqual(other.read_text(), "manual config")
                self.assertFalse(self.config.exists())
                self.assertFalse(self.binary.exists())
                other.unlink()

    def test_dangling_competing_config_symlink_is_refused(self):
        other = self.directory / "config.json"
        other.symlink_to(self.home / "missing-config")
        self.activate(success=False)
        self.assertTrue(other.is_symlink())
        self.assertFalse(self.config.exists())
        self.assertFalse(self.binary.exists())

    def test_bootstrap_only_preserves_existing_json_config(self):
        other = self.directory / "config.json"
        other.write_text('{"manual": true}')
        self.activate("empty")
        self.assertEqual(other.read_text(), '{"manual": true}')
        self.assertFalse(self.config.exists())
        self.assertTrue(self.binary.is_file())

    def test_yml_configuration(self):
        target = self.directory / "config.yml"
        target.write_text("tui: {alternate-screen: never}\n")
        self.activate("yml")
        self.assertEqual(self.read_config(target)["tui"]["alternate-screen"], "never")
        self.assertFalse(self.config.exists())

    def test_dry_run_has_no_side_effects(self):
        self.directory.rmdir()
        self.activate(dry_run=True)
        self.assertFalse(self.directory.exists())
        self.assertFalse(self.config.exists())
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.binary.parent.exists())

    def test_empty_settings_preserve_config_and_disabled_module_skips_install(self):
        for name in ["disabled", "empty"]:
            self.config.write_text("tui: {theme: light}\n")
            before = self.config.read_bytes()
            self.activate(name)
            self.assertEqual(self.config.read_bytes(), before)
            self.assertEqual(self.binary.exists(), name == "empty")

    def test_bootstrap_installs_then_calls_the_installed_updater(self):
        self.activate()
        self.assertFalse(self.binary.is_symlink())
        self.assertEqual(stat.S_IMODE(self.binary.stat().st_mode), 0o755)
        self.assertEqual(
            subprocess.check_output([str(self.binary)], text=True).strip(),
            "bootstrap-fixture",
        )
        replacement = self.binary.with_suffix(".updated")
        updated = '#!/bin/sh\necho "$1" > "$0.updates"\n'
        replacement.write_text(updated)
        replacement.chmod(0o755)
        replacement.replace(self.binary)
        before = self.binary.stat()
        self.activate()
        self.assertEqual(self.binary.read_text(), updated)
        self.assertEqual(Path(str(self.binary) + ".updates").read_text(), "update\n")
        self.assertEqual(self.binary.stat().st_ino, before.st_ino)
        self.assertEqual(self.binary.stat().st_mtime_ns, before.st_mtime_ns)

    def test_existing_binary_symlink_runs_its_updater(self):
        existing = self.home / "existing-install"
        existing.write_text('#!/bin/sh\necho "$1" > "$0.updates"\n')
        existing.chmod(0o755)
        self.binary.parent.mkdir(parents=True)
        self.binary.symlink_to(existing)
        self.activate()
        self.assertTrue(self.binary.is_symlink())
        self.assertEqual(self.binary.readlink(), existing)
        self.assertEqual(Path(str(self.binary) + ".updates").read_text(), "update\n")

    def test_failed_download_does_not_install_a_binary(self):
        with patch.dict(os.environ, {"POLYTOKEN_TEST_CURL_FAIL": "1"}):
            self.activate(success=False)
        self.assertFalse(self.binary.exists())

    def test_store_symlink_config_is_refused(self):
        self.config.symlink_to(MANIFEST["storeConfig"])
        target = self.config.readlink()
        self.activate(success=False)
        self.assertEqual(self.config.readlink(), target)

    def test_array_merge_counts_order_and_idempotence(self):
        cases = [
            ([], ["a", "b", "a"]),
            (["b", "a"], ["a", "c", "a"]),
            (["a", "a", "a"], ["a", "a"]),
            ([[1], {"x": 1}, None], [[1], [2], {"x": 1}, False]),
        ]
        for manual, declared in cases:
            with self.subTest(manual=manual, declared=declared):

                def merge(left, right):
                    result = subprocess.run(
                        [
                            "jaq",
                            "-n",
                            "--argjson",
                            "dynamic",
                            json.dumps({"array": left}),
                            "--argjson",
                            "static",
                            json.dumps({"array": right}),
                            "-f",
                            MANIFEST["filter"],
                        ],
                        check=True,
                        capture_output=True,
                        text=True,
                    )
                    return json.loads(result.stdout)["array"]

                merged = merge(manual, declared)
                self.assertEqual(merged[: len(manual)], manual)

                def count(values):
                    return collections.Counter(
                        json.dumps(value, sort_keys=True) for value in values
                    )

                self.assertEqual(count(merged), count(manual) | count(declared))
                self.assertEqual(merge(merged, declared), merged)


if __name__ == "__main__":
    unittest.main(verbosity=2)
