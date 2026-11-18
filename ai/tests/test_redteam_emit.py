"""AI-1～AI-3／DM-3：情境輸出可直接交給 Node 鏈上重播腳本。"""
import json
import subprocess
import sys

import pytest

from fairticket_ai.redteam import PROFILES, generate_redteam, main


@pytest.mark.parametrize("profile", PROFILES)
@pytest.mark.parametrize("mode", ["lottery", "batch"])
def test_emit_structure(profile, mode, tmp_path, monkeypatch, capsys):
    target = tmp_path / "scenario.json"
    monkeypatch.setattr(sys, "argv", ["redteam", "--emit", profile, "--mode", mode,
                                     "--seed", "17", "--out", str(target)])
    main()
    assert capsys.readouterr().out == ""
    sc = json.loads(target.read_text(encoding="utf-8"))
    assert sc == generate_redteam(profile, seed=17, mode=mode)
    assert sc["funders"] and len(sc["actors"]) == 220
    assert sum(a["isScalper"] for a in sc["actors"]) == 20
    for a in sc["actors"]:
        assert {"id", "role", "isScalper", "group", "fundings", "regDelaySec",
                "claimDelaySec", "releaseAfterClaimSec", "leaveQueue", "checkIn"} <= a.keys()
        assert all({"funder", "atSec", "wei"} <= fd.keys() for fd in a["fundings"])
    for f in sc["funders"]:
        assert {"id", "kind", "fundedBy", "createdAtSec", "balanceWei"} <= f.keys()
    subprocess.run(["node", "-e", "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(s.actors.length!==220)process.exit(1)", str(target)], check=True)


@pytest.mark.parametrize("profile", PROFILES)
def test_emit_ring_size(profile, tmp_path, monkeypatch):
    target = tmp_path / "small.json"
    monkeypatch.setattr(sys, "argv", ["redteam", "--emit", profile, "--ring", "7", "--out", str(target)])
    main()
    sc = json.loads(target.read_text(encoding="utf-8"))
    assert len(sc["actors"]) == 207
    assert sum(a["isScalper"] for a in sc["actors"]) == 7

@pytest.mark.parametrize("profile", PROFILES)
def test_normal_default_unchanged(profile):
    assert generate_redteam(profile) == generate_redteam(profile, n_normal=200)


@pytest.mark.parametrize("profile", PROFILES)
@pytest.mark.parametrize("count", [12, 24, 60, 200])
def test_normal_groups(profile, count):
    sc = generate_redteam(profile, ring_size=4, n_normal=count)
    normal = [a for a in sc["actors"] if not a["isScalper"]]
    assert len(normal) == count
    assert len(sc["actors"]) == count + 4
    sizes = [sum(a["role"] == role for a in normal) for role in ("club", "friends", "company", "solo")]
    assert sizes == [max(3, int(n * count / 200)) for n in (10, 6, 12, 6)]
    assert sum(sizes) <= count


def test_normal_too_small():
    with pytest.raises(ValueError, match="至少 12"):
        generate_redteam("baseline", n_normal=8)


def test_normal_cli(tmp_path, monkeypatch):
    target = tmp_path / "small.json"
    monkeypatch.setattr(sys, "argv", ["redteam", "--emit", "baseline", "--normal", "24", "--out", str(target)])
    main()
    assert len(json.loads(target.read_text(encoding="utf-8"))["actors"]) == 44
