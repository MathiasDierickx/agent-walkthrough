#!/usr/bin/env python3
"""Write the BrewBox demo tour (a review of a synthetic pull request) and open it.

    python3 examples/make-demo-tour.py [--no-open]

The tour goes to <tours_dir>/brewbox-demo/ like any tour an agent makes, so it shows
up in the Walkthroughs bar. It is also a worked example of the tour format.
"""
import json, os, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
ROOT = os.path.join(HERE, "brewbox")
sys.path.insert(0, os.path.join(REPO, "skills", "walkthrough"))
from config import TOURS  # noqa: E402

DIR = os.path.join(TOURS, "brewbox-demo")
BASE = os.path.join(DIR, "base")

OVERVIEW = """flowchart TB
  PSP[Payment provider] -- POST /webhooks/payments --> H[PaymentWebhookHandler]
  H --> S[OrderService.placeOrder]
  S --> R[(orders table)]
  S -. OrderPlaced .-> Q[[order-events queue]]
  Q --> W[FulfilmentWorker]
  W --> M[Mailer]
  W --> B[Roastery]
  classDef new fill:#dcfce7,stroke:#15803d
  class S,R new"""

SEQUENCE = """sequenceDiagram
  autonumber
  participant PSP as Payment provider
  participant H as PaymentWebhookHandler
  participant S as OrderService
  participant T as orders table
  participant Q as order-events (SQS)
  participant W as FulfilmentWorker
  PSP->>H: POST checkout.paid (x-signature)
  H->>H: verifySignature (HMAC-SHA256)
  H->>S: placeOrder(paymentId, customer, plan)
  S->>T: get PAYMENT#35;paymentId
  alt first delivery
    S->>T: TransactWrite ORDER#35;id + PAYMENT#35;paymentId<br/>(PAYMENT#35; must not exist)
    S-)Q: OrderPlaced {orderId}
    H-->>PSP: 201 orderId
  else retry (guard exists)
    S-->>H: existing orderId, duplicate
    H-->>PSP: 200 orderId
  end
  Q-)W: OrderPlaced
  W->>W: reserveBeans, send confirmation mail"""

RACE = """sequenceDiagram
  participant A as delivery 1
  participant B as retry (same paymentId)
  participant T as orders table
  A->>T: get PAYMENT#35;pay_1 → none
  B->>T: get PAYMENT#35;pay_1 → none
  A->>T: TransactWrite (PAYMENT#35;pay_1 must not exist) ✓
  B->>T: TransactWrite (PAYMENT#35;pay_1 must not exist) ✗ ConditionFailed
  B->>T: get PAYMENT#35;pay_1 → order of delivery 1
  Note over A,B: one order, one OrderPlaced event, one mail"""


def tour():
    b = lambda f: os.path.join(BASE, f)
    return {
        "title": "PR #42 · Idempotent payment webhook",
        "status": "ready",
        "summary": "The payment provider retries webhooks; today every retry creates a second order and a second confirmation mail. This PR makes placeOrder idempotent on the paymentId.",
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "window": "PR #42 idempotent webhook",
        "color": "#0f766e",
        "root": ROOT,
        "folders": [ROOT],
        "steps": [
            {
                "id": "map", "act": "1 · The map", "title": "What changes, on one page",
                "story": "**Problem:** the payment provider delivers `checkout.paid` *at least once*. "
                         "A retry today creates a second order, and the worker sends a second confirmation mail.\n\n"
                         "**Change:** `placeOrder` becomes idempotent on `paymentId`: a guard item "
                         "`PAYMENT#<paymentId>` is written in the same transaction as the order.\n\n"
                         "Two tabs on the left: the **sequence** with "
                         "both the first delivery and a retry, and the **flow** (green = changed).\n\n"
                         "*Left out:* the worker itself does not change; step 5 only checks that it is safe to run twice.",
                "layout": {"orientation": 0, "groups": [{"size": 0.62}, {"size": 0.38}]},
                "panes": [
                    {"diagram": OVERVIEW, "title": "Flow", "group": 1},
                    {"diagram": SEQUENCE, "title": "Sequence", "group": 1, "active": True},
                    {"file": "src/services/order-service.ts", "start": 24, "end": 55, "group": 2},
                ],
            },
            {
                "id": "handler", "act": "2 · Walk the flow", "title": "The webhook passes the paymentId along",
                "story": "Entry point. The signature check is unchanged.\n\n"
                         "New: `paymentId: event.id` goes into the command, and a retry answers **200** "
                         "instead of **201**, so the provider stops retrying.\n\n"
                         "**Review question:** is `event.id` stable across retries at this provider, or "
                         "does each delivery get its own id? (The docs say stable.)",
                "panes": [{"file": "src/handlers/payment-webhook.ts", "base": b("src/handlers/payment-webhook.ts"),
                           "baseLabel": "main", "ranges": [[31, 38]]}],
            },
            {
                "id": "service", "act": "2 · Walk the flow", "title": "placeOrder: look up first, then write once",
                "story": "The core of the PR.\n\n"
                         "1. Look up the guard: a known payment returns the existing order (`duplicate: true`).\n"
                         "2. Otherwise `createOnce` writes order + guard **atomically**.\n"
                         "3. Only a fresh order publishes `OrderPlaced`: no second mail.\n\n"
                         "The lookup alone is not enough (two deliveries can pass it at the same time): see step 6.",
                "panes": [{"file": "src/services/order-service.ts", "base": b("src/services/order-service.ts"),
                           "baseLabel": "main", "ranges": [[28, 30], [42, 54]]}],
            },
            {
                "id": "repository", "act": "2 · Walk the flow", "title": "One transaction, one guard item",
                "story": "`createOnce` puts `ORDER#<id>` and `PAYMENT#<paymentId>` in one `TransactWriteItems`, "
                         "with the condition that the guard does not exist yet. That condition is what makes "
                         "the race safe.\n\n[findByPaymentId](open:src/repositories/order-repository.ts#L23-L27) reads the guard, then the order.",
                "layout": {"orientation": 0, "groups": [{"size": 0.5}, {"size": 0.5}]},
                "panes": [
                    {"file": "src/repositories/order-repository.ts", "ranges": [[23, 27], [29, 38]]},
                    {"file": "src/services/order-service.ts", "start": 42, "end": 51},
                ],
            },
            {
                "id": "worker", "act": "2 · Walk the flow", "title": "Downstream: the worker stays as it is",
                "story": "SQS delivers at least once too. `reserveBeans` is idempotent by `orderId` and the mail "
                         "now goes out once per order because the event is published once per order.\n\n"
                         "⚠️ A redelivered SQS message would still send the mail twice, and if publishing "
                         "`OrderPlaced` fails after the order was written, a retry returns the order without "
                         "publishing it again (a transactional outbox would close that gap). Both are out of "
                         "scope here, but worth a follow-up issue.",
                "panes": [{"file": "src/workers/fulfilment-worker.ts", "ranges": [[18, 22]]}],
            },
            {
                "id": "race", "act": "3 · Decisions & risks", "title": "Two deliveries at the same moment",
                "story": "The case the lookup cannot catch. Both deliveries see no guard; the conditional write "
                         "lets exactly one win. The loser catches `ConditionFailed` and returns the winner's order.\n\n"
                         "**Review question:** `winner!` assumes the guard is readable right after the failed "
                         "write. With a strongly consistent read that holds; is the table client configured for it?",
                "layout": {"orientation": 0, "groups": [{"size": 0.5}, {"size": 0.5}]},
                "panes": [
                    {"diagram": RACE, "title": "Race"},
                    {"file": "src/services/order-service.ts", "ranges": [[44, 49]]},
                ],
            },
            {
                "id": "tests", "act": "4 · Safety nets", "title": "The retry is covered, the race is not",
                "story": "Two tests: a first delivery creates one order and one event; a retry returns the same "
                         "order and publishes nothing.\n\n"
                         "Missing: a test where `transactPut` throws `ConditionFailed` (the race from step 6).",
                "layout": {"orientation": 0, "groups": [{"size": 0.5}, {"size": 0.5}]},
                "panes": [
                    {"file": "tests/order-service.test.ts", "ranges": [[29, 38]]},
                    {"file": "src/services/order-service.ts", "ranges": [[28, 30]]},
                ],
            },
        ],
    }


NOTES = {
    "steps": [
        {"key": "handler", "index": 1, "title": "The webhook passes the paymentId along",
         "note": "Checked the provider docs: event.id is the same on every retry. OK."},
        {"key": "race", "index": 5, "title": "Two deliveries at the same moment",
         "note": "Please add a test for the ConditionFailed path before merging."},
    ],
    "comments": [
        {"id": "demo1", "step": 2, "file": os.path.join(ROOT, "src/services/order-service.ts"), "side": "RIGHT",
         "start": 48, "end": 48, "text": "Use a strongly consistent read here, or this can be undefined."},
    ],
    "lastStep": 0,
}


def main():
    os.makedirs(DIR, exist_ok=True)
    shutil.rmtree(BASE, ignore_errors=True)
    shutil.copytree(os.path.join(ROOT, ".base"), BASE)
    with open(os.path.join(DIR, "tour.json"), "w") as f:
        json.dump(tour(), f, indent=2, ensure_ascii=False)
    with open(os.path.join(DIR, "tour.notes.json"), "w") as f:
        json.dump(NOTES, f, indent=2, ensure_ascii=False)
    print(os.path.join(DIR, "tour.json"))
    if "--no-open" not in sys.argv:
        subprocess.run([os.path.join(REPO, "skills", "walkthrough", "wt"), "tour", os.path.join(DIR, "tour.json")])


if __name__ == "__main__":
    main()
