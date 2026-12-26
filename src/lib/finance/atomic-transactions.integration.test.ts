import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.SUPABASE_TEST_URL;
const anonKey = process.env.SUPABASE_TEST_ANON_KEY;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const enabled = Boolean(url && anonKey && serviceKey);

describe.skipIf(!enabled)("atomic finance RPCs (local Supabase)", () => {
  const admin = createClient(url ?? "http://127.0.0.1:54321", serviceKey ?? "integration-tests-disabled", { auth: { persistSession: false } });
  const client = createClient(url ?? "http://127.0.0.1:54321", anonKey ?? "integration-tests-disabled", { auth: { persistSession: false } });
  const email = `atomic-${Date.now()}@example.test`;
  const password = "local-integration-test-password";
  let userId = "";
  let sourceId = "";
  let destinationId = "";

  beforeAll(async () => {
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw created.error ?? new Error("User creation failed");
    userId = created.data.user.id;
    const signedIn = await client.auth.signInWithPassword({ email, password });
    if (signedIn.error) throw signedIn.error;
    const accounts = await admin.from("accounts").insert([
      { user_id: userId, name: "Source", type: "main_bank", balance: 1000 },
      { user_id: userId, name: "Destination", type: "cash", balance: 0 }
    ]).select("id,name");
    if (accounts.error) throw accounts.error;
    sourceId = accounts.data.find((row) => row.name === "Source")!.id;
    destinationId = accounts.data.find((row) => row.name === "Destination")!.id;
  });

  afterAll(async () => {
    if (userId) await admin.auth.admin.deleteUser(userId);
  });

  const base = () => ({
    p_amount: 100,
    p_account_id: sourceId,
    p_transaction_date: "2026-07-29",
    p_cycle_start_date: "2026-07-25"
  });

  it("serializes two concurrent expenses without losing either debit", async () => {
    const [first, second] = await Promise.all([
      client.rpc("create_finance_transaction", { p_type: "expense", ...base() }),
      client.rpc("create_finance_transaction", { p_type: "expense", ...base() })
    ]);
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    const balance = await admin.from("accounts").select("balance").eq("id", sourceId).single();
    expect(Number(balance.data!.balance)).toBe(800);
  });

  it("serializes transfers and rolls an overdrawn transfer back without destination credit", async () => {
    await admin.from("accounts").update({ balance: 150 }).eq("id", sourceId);
    await admin.from("accounts").update({ balance: 0 }).eq("id", destinationId);
    const args = { p_type: "transfer", p_destination_account_id: destinationId, ...base() };
    const results = await Promise.all([client.rpc("create_finance_transaction", args), client.rpc("create_finance_transaction", args)]);
    expect(results.filter((result) => result.error === null)).toHaveLength(1);
    expect(results.filter((result) => result.error?.message.includes("FINANCE_INSUFFICIENT_BALANCE"))).toHaveLength(1);
    const accounts = await admin.from("accounts").select("id,balance").in("id", [sourceId, destinationId]);
    const balances = new Map(accounts.data!.map((row) => [row.id, Number(row.balance)]));
    expect(balances.get(sourceId)).toBe(50);
    expect(balances.get(destinationId)).toBe(100);
  });

  it("rolls back the transaction and cash debit when a child reference is invalid", async () => {
    await admin.from("accounts").update({ balance: 500 }).eq("id", sourceId);
    const before = await admin.from("transactions").select("id", { count: "exact", head: true }).eq("user_id", userId);
    const result = await client.rpc("create_finance_transaction", {
      p_type: "credit_card_payment",
      p_credit_card_id: "00000000-0000-0000-0000-000000000001",
      ...base()
    });
    expect(result.error?.message).toContain("FINANCE_INVALID_REFERENCE");
    const [account, after] = await Promise.all([
      admin.from("accounts").select("balance").eq("id", sourceId).single(),
      admin.from("transactions").select("id", { count: "exact", head: true }).eq("user_id", userId)
    ]);
    expect(Number(account.data!.balance)).toBe(500);
    expect(after.count).toBe(before.count);
  });

  it("serializes concurrent debt payments without losing either debt reduction", async () => {
    await admin.from("accounts").update({ balance: 1000 }).eq("id", sourceId);
    const debt = await admin.from("debts").insert({
      user_id: userId, name: "Concurrent debt", type: "other",
      original_amount: 500, remaining_balance: 500, monthly_payment: 100
    }).select("id").single();
    if (debt.error) throw debt.error;
    const args = {
      p_type: "debt_payment", p_amount: 100, p_account_id: sourceId,
      p_debt_id: debt.data.id, p_transaction_date: "2026-07-29",
      p_cycle_start_date: "2026-07-25"
    };
    const results = await Promise.all([
      client.rpc("create_finance_transaction", args),
      client.rpc("create_finance_transaction", args)
    ]);
    expect(results.every((result) => result.error === null)).toBe(true);
    const remaining = await admin.from("debts").select("remaining_balance").eq("id", debt.data.id).single();
    expect(Number(remaining.data!.remaining_balance)).toBe(300);
  });

  it("keeps interest-free balances derived from the full payment history, including edits and deletes", async () => {
    const account = await admin.from("accounts").update({ balance: 1000 }).eq("id", sourceId);
    expect(account.error).toBeNull();
    const debt = await client.from("debts").insert({
      user_id: userId, name: "Ledger-derived debt", type: "interest_free",
      original_amount: 500, remaining_balance: 400, monthly_payment: 100
    }).select("id,remaining_balance").single();
    if (debt.error) throw debt.error;
    const debtId = debt.data.id;
    expect(Number(debt.data.remaining_balance)).toBe(500);
    const assertBalance = async (expected: number, expectedPaid: number) => {
      const [remaining, payments] = await Promise.all([
        client.from("debts").select("remaining_balance").eq("id", debtId).single(),
        client.from("debt_payments").select("amount").eq("debt_id", debtId)
      ]);
      expect(remaining.error).toBeNull();
      expect(payments.error).toBeNull();
      expect(Number(remaining.data!.remaining_balance)).toBe(expected);
      expect(Math.round(payments.data!.reduce((sum, row) => sum + Number(row.amount), 0) * 100)).toBe(Math.round(expectedPaid * 100));
    };
    const args = { p_type: "debt_payment", ...base(), p_related_entity_id: debtId, p_debt_id: debtId };
    const results = await Promise.all([
      client.rpc("create_finance_transaction", args),
      client.rpc("create_finance_transaction", { ...args, p_amount: 50.25 })
    ]);
    expect(results.every((result) => result.error === null)).toBe(true);
    await assertBalance(349.75, 150.25);

    // Old clients and stale settings forms must not overwrite the derived balance.
    const stale = await client.from("debts").update({ remaining_balance: 123, monthly_payment: 40, paused: true }).eq("id", debtId);
    expect(stale.error).toBeNull();
    await assertBalance(349.75, 150.25);
    const resume = await client.from("debts").update({ paused: false }).eq("id", debtId);
    expect(resume.error).toBeNull();
    await assertBalance(349.75, 150.25);

    const firstId = results[0].data.transaction_id;
    const updated = await client.rpc("update_finance_transaction", {
      p_transaction_id: firstId, ...args, p_amount: 75
    });
    expect(updated.error).toBeNull();
    await assertBalance(374.75, 125.25);
    const deleted = await client.rpc("delete_finance_transaction", { p_transaction_id: results[1].data.transaction_id });
    expect(deleted.error).toBeNull();
    await assertBalance(425, 75);
    const corrected = await client.from("debts").update({ original_amount: 550 }).eq("id", debtId);
    expect(corrected.error).toBeNull();
    await assertBalance(475, 75);
    const cash = await admin.from("accounts").select("balance").eq("id", sourceId).single();
    expect(Number(cash.data!.balance)).toBe(925);
    const removeLast = await client.rpc("delete_finance_transaction", { p_transaction_id: firstId });
    expect(removeLast.error).toBeNull();
    await assertBalance(550, 0);
  });

  it("preserves explicit opening repayments separately from payment history and cash", async () => {
    const before = await client.from("accounts").select("balance").eq("id", sourceId).single();
    const debt = await client.from("debts").insert({
      user_id: userId, name: "Already partly repaid", type: "interest_free",
      original_amount: 500, opening_paid_amount: 200, remaining_balance: 1
    }).select("id,remaining_balance").single();
    if (debt.error) throw debt.error;
    expect(Number(debt.data.remaining_balance)).toBe(300);
    const history = await client.from("debt_payments").select("id", { count: "exact", head: true }).eq("debt_id", debt.data.id);
    expect(history.count).toBe(0);
    const change = await client.from("debts").update({ opening_paid_amount: 250 }).eq("id", debt.data.id).select("remaining_balance").single();
    expect(change.error).toBeNull();
    expect(Number(change.data!.remaining_balance)).toBe(250);
    const bad = await client.from("debts").update({ opening_paid_amount: 501 }).eq("id", debt.data.id);
    expect(bad.error?.message).toContain("DEBT_OPENING_PAID_EXCEEDS_PRINCIPAL");
    const after = await client.from("accounts").select("balance").eq("id", sourceId).single();
    expect(after.data!.balance).toBe(before.data!.balance);
  });

  it("reconciles direct interest-free ledger changes for both old and new debts", async () => {
    const created = await client.from("debts").insert([
      { user_id: userId, name: "Ledger A", type: "interest_free", original_amount: 100, remaining_balance: 100 },
      { user_id: userId, name: "Ledger B", type: "interest_free", original_amount: 200, remaining_balance: 200 }
    ]).select("id,name");
    if (created.error) throw created.error;
    const a = created.data.find((row) => row.name === "Ledger A")!.id;
    const b = created.data.find((row) => row.name === "Ledger B")!.id;
    const readBalances = async () => {
      const result = await client.from("debts").select("id,remaining_balance").in("id", [a, b]);
      expect(result.error).toBeNull();
      return [a, b].map((id) => Number(result.data!.find((row) => row.id === id)!.remaining_balance));
    };
    const pay = (amount: number) => client.from("debt_payments").insert({
      user_id: userId, debt_id: a, amount, paid_date: "2026-07-29", source: "manual"
    }).select("id").single();
    const [first, second] = await Promise.all([pay(30), pay(20)]);
    expect(first.error).toBeNull();
    expect(second.error).toBeNull();
    expect(await readBalances()).toEqual([50, 200]);
    const transfer = await client.from("debt_payments").update({ debt_id: b, amount: 40 }).eq("id", first.data!.id);
    expect(transfer.error).toBeNull();
    expect(await readBalances()).toEqual([80, 160]);
    const deleteB = await client.from("debt_payments").delete().eq("id", first.data!.id);
    expect(deleteB.error).toBeNull();
    expect(await readBalances()).toEqual([80, 200]);
    const overpayment = await client.from("debt_payments").update({ amount: 120 }).eq("id", second.data!.id);
    expect(overpayment.error).toBeNull();
    expect(await readBalances()).toEqual([0, 200]);
    const deleteA = await client.from("debt_payments").delete().eq("id", second.data!.id);
    expect(deleteA.error).toBeNull();
    expect(await readBalances()).toEqual([100, 200]);
  });

  it("materializes an account subscription once per cycle under concurrent retries", async () => {
    await admin.from("accounts").update({ balance: 1000 }).eq("id", sourceId);
    const subscription = await admin.from("subscriptions").insert({
      user_id: userId, name: "Concurrent subscription", frequency: "monthly",
      price: 125, billing_day: 1, source_account_id: sourceId, active: true
    }).select("id").single();
    if (subscription.error) throw subscription.error;
    const call = (cycle: string) => client.rpc("materialize_due_subscription_charge", {
      p_subscription_id: subscription.data.id,
      p_cycle_start_date: cycle,
      p_transaction_date: cycle
    });
    const concurrent = await Promise.all([call("2026-07-25"), call("2026-07-25")]);
    expect(concurrent.map((result) => result.data?.status).sort()).toEqual(["already_processed", "created"]);
    const retry = await call("2026-07-25");
    expect(retry.data?.status).toBe("already_processed");
    const [transactions, balance] = await Promise.all([
      admin.from("transactions").select("id", { count: "exact", head: true }).eq("related_entity_id", subscription.data.id).eq("cycle_start_date", "2026-07-25"),
      admin.from("accounts").select("balance").eq("id", sourceId).single()
    ]);
    expect(transactions.count).toBe(1);
    expect(Number(balance.data!.balance)).toBe(875);
    const nextCycle = await call("2026-08-25");
    expect(nextCycle.data?.status).toBe("created");
  });

  it("materializes a card subscription without reducing cash", async () => {
    const card = await admin.from("credit_cards").insert({
      user_id: userId, name: "Subscription card", billing_cut_day: 15, payment_due_day: 25
    }).select("id").single();
    if (card.error) throw card.error;
    const subscription = await admin.from("subscriptions").insert({
      user_id: userId, name: "Card subscription", frequency: "monthly", price: 80,
      billing_day: 1, source_card_id: card.data.id, active: true
    }).select("id").single();
    if (subscription.error) throw subscription.error;
    const before = await admin.from("accounts").select("balance").eq("id", sourceId).single();
    const result = await client.rpc("materialize_due_subscription_charge", {
      p_subscription_id: subscription.data.id,
      p_cycle_start_date: "2026-07-25", p_transaction_date: "2026-07-25"
    });
    expect(result.data?.status).toBe("created");
    const [after, cardRows] = await Promise.all([
      admin.from("accounts").select("balance").eq("id", sourceId).single(),
      admin.from("card_transactions").select("id", { count: "exact", head: true }).eq("transaction_id", result.data.transaction_id)
    ]);
    expect(after.data!.balance).toBe(before.data!.balance);
    expect(cardRows.count).toBe(1);
  });

  it("materializes an installment and final remainder exactly once per cycle", async () => {
    const card = await admin.from("credit_cards").insert({
      user_id: userId, name: "Installment card", billing_cut_day: 15, payment_due_day: 25
    }).select("id").single();
    if (card.error) throw card.error;
    const debt = await admin.from("debts").insert({
      user_id: userId, name: "Remainder installment", type: "installment",
      original_amount: 150, remaining_balance: 150, monthly_payment: 100,
      card_id: card.data.id, active: true
    }).select("id").single();
    if (debt.error) throw debt.error;
    const call = (cycle: string) => client.rpc("materialize_due_installment_charge", {
      p_debt_id: debt.data.id, p_cycle_start_date: cycle, p_transaction_date: cycle
    });
    const concurrent = await Promise.all([call("2026-07-25"), call("2026-07-25")]);
    expect(concurrent.map((result) => result.data?.status).sort()).toEqual(["already_processed", "created"]);
    const retry = await call("2026-07-25");
    expect(retry.data?.status).toBe("already_processed");
    const next = await call("2026-08-25");
    expect(next.data?.status).toBe("created");
    const [remaining, transactions, cardRows, payments] = await Promise.all([
      admin.from("debts").select("remaining_balance").eq("id", debt.data.id).single(),
      admin.from("transactions").select("amount").eq("related_entity_id", debt.data.id).order("cycle_start_date"),
      admin.from("card_transactions").select("id", { count: "exact", head: true }).eq("card_id", card.data.id),
      admin.from("debt_payments").select("id", { count: "exact", head: true }).eq("debt_id", debt.data.id)
    ]);
    expect(Number(remaining.data!.remaining_balance)).toBe(0);
    expect(transactions.data!.map((row) => Number(row.amount))).toEqual([100, 50]);
    expect(cardRows.count).toBe(2);
    expect(payments.count).toBe(2);
  });

  async function createActiveCard(name: string, billingCutDay = 1) {
    const card = await admin.from("credit_cards").insert({
      user_id: userId, name, billing_cut_day: billingCutDay, payment_due_day: 25, active: true
    }).select("id").single();
    if (card.error) throw card.error;
    return card.data.id;
  }

  it("guards only card deactivation when billed or current-cycle obligations exist", async () => {
    const billedCard = await createActiveCard("Billed guard");
    const billedCharge = await client.rpc("create_finance_transaction", {
      p_type: "credit_card_expense", p_amount: 100, p_credit_card_id: billedCard,
      p_transaction_date: "2000-01-01", p_cycle_start_date: "2000-01-01"
    });
    expect(billedCharge.error).toBeNull();
    const billedResult = await client.from("credit_cards").update({ active: false }).eq("id", billedCard);
    expect(billedResult.error?.message).toContain("CARD_DEACTIVATE_BILLED_OUTSTANDING");

    const currentCard = await createActiveCard("Current guard", 1);
    const currentCharge = await client.rpc("create_finance_transaction", {
      p_type: "credit_card_expense", p_amount: 75, p_credit_card_id: currentCard,
      p_transaction_date: "2099-01-01", p_cycle_start_date: "2099-01-01"
    });
    expect(currentCharge.error).toBeNull();
    const currentResult = await client.from("credit_cards").update({ active: false }).eq("id", currentCard);
    expect(currentResult.error?.message).toContain("CARD_DEACTIVATE_CURRENT_SPENDING");
  });

  it("blocks deactivation for active and scheduled linked payment sources", async () => {
    const subscriptionCard = await createActiveCard("Subscription guard");
    await admin.from("subscriptions").insert({
      user_id: userId, name: "Active card source", frequency: "monthly", price: 10,
      billing_day: 1, source_card_id: subscriptionCard, active: true
    });
    const subscriptionResult = await client.from("credit_cards").update({ active: false }).eq("id", subscriptionCard);
    expect(subscriptionResult.error?.message).toContain("CARD_DEACTIVATE_ACTIVE_SUBSCRIPTION");

    const installmentCard = await createActiveCard("Installment guard");
    await admin.from("debts").insert({
      user_id: userId, name: "Active linked installment", type: "installment",
      original_amount: 100, remaining_balance: 100, monthly_payment: 10,
      card_id: installmentCard, active: true
    });
    const installmentResult = await client.from("credit_cards").update({ active: false }).eq("id", installmentCard);
    expect(installmentResult.error?.message).toContain("CARD_DEACTIVATE_ACTIVE_INSTALLMENT");

    const scheduledCard = await createActiveCard("Scheduled guard");
    await admin.from("subscriptions").insert({
      user_id: userId, name: "Scheduled card source", frequency: "monthly", price: 10,
      billing_day: 1, next_source_card_id: scheduledCard,
      next_source_effective_from: "2099-01-01", active: false
    });
    const scheduledResult = await client.from("credit_cards").update({ active: false }).eq("id", scheduledCard);
    expect(scheduledResult.error?.message).toContain("CARD_DEACTIVATE_NEXT_SUBSCRIPTION_SOURCE");
  });

  it("allows clean deactivation, ordinary inactive edits, and reactivation", async () => {
    const cardId = await createActiveCard("Clean deactivation");
    const deactivated = await client.from("credit_cards").update({ active: false }).eq("id", cardId);
    expect(deactivated.error).toBeNull();
    const edited = await client.from("credit_cards").update({ name: "Edited while inactive", billing_cut_day: 2 }).eq("id", cardId);
    expect(edited.error).toBeNull();
    const reactivated = await client.from("credit_cards").update({ active: true }).eq("id", cardId);
    expect(reactivated.error).toBeNull();
  });
});
