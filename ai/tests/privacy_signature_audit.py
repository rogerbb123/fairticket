"""Explicitly run these local authorization audit tests."""
from inspect import signature
from time import time

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import HTTPException

from fairticket_ai import api


def test_authorization_rejects_a_different_event(monkeypatch):
    organizer = Account.create()
    monkeypatch.setattr(api, "get_event_params", lambda event_id: {"organizer": organizer.address})
    ts = int(time())
    signed = organizer.sign_message(encode_defunct(text=api.admin_message(1, ts)))
    sig = "0x" + signed.signature.hex().removeprefix("0x")
    api.require_organizer(1, organizer.address, str(ts), sig)
    with pytest.raises(HTTPException) as rejected:
        api.require_organizer(2, organizer.address, str(ts), sig)
    assert rejected.value.status_code in (401, 403)


@pytest.mark.xfail(strict=True, reason="Authorization message does not yet bind the action or deployment", raises=AssertionError)
def test_admin_message_binds_operation_and_deployment():
    # Inspect the authorization contract; no replay request is constructed or sent.
    names = set(signature(api.admin_message).parameters)
    assert {"operation", "deployment"} <= names
