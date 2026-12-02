package com.clicpos.nativeprinter

import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

fun main() {
    val master = ClicPOSMasterHttpServer
    val method = master.javaClass.declaredMethods.single { it.name == "handleCustomerUpsert" }
        .also { it.isAccessible = true }
    fun seed(field: String, value: Any) {
        master.javaClass.getDeclaredField(field).also { it.isAccessible = true }.set(master, value)
    }
    fun terminal(id: String, rnc: Boolean, phone: Boolean) = JSONObject().put("id", id)
        .put("config", JSONObject().put("currentDeviceId", "device-$id")
            .put("erpBinding", JSONObject().put("terminalId", id).put("tenantId", "tenant").put("companyId", "company"))
            .put("customer_duplicate_policy", JSONObject().put("rnc", rnc).put("phone", phone)))
    seed("configSnapshot", JSONObject()
        .put("masterSetupContext", JSONObject().put("erpEnabled", true).put("tenantId", "tenant").put("companyId", "company"))
        .put("terminals", JSONArray().put(terminal("on", true, true)).put(terminal("off", false, false))))
    fun customer(id: String, taxId: String, phone: String = "", company: String = "company") = JSONObject()
        .put("id", id).put("name", id).put("taxId", taxId).put("phone", phone).put("company_id", company)
    seed("catalogSnapshots", JSONObject().put("customers", JSONArray()
        .put(customer("outside", "101123456", company = "foreign"))
        .put(customer("with-phone", "", "+1 (809) 555-0100"))))

    val executor = Executors.newCachedThreadPool()
    val durable = mutableListOf<JSONObject>()
    val persist: (JSONObject) -> Boolean = { snapshot -> durable.add(JSONObject(snapshot.toString())) }
    fun send(row: JSONObject, terminal: String, reserve: Boolean, event: String = "unused", editing: Boolean = false): Pair<Int, JSONObject> {
        val loopback = InetAddress.getLoopbackAddress()
        val body = JSONObject().put("customer", row).put("terminalId", terminal).put("editing", editing)
            .put("mutation", JSONObject().put("id", event).put("customerId", row.getString("id"))
                .put("terminalId", terminal).put("createdAt", "2026-12-02T12:00:00Z"))
        return ServerSocket(0, 1, loopback).use { server ->
            val handling = executor.submit {
                server.accept().use { socket ->
                    method.invoke(master, socket, body.toString(), mapOf("x-device-id" to "device-$terminal"), reserve, !reserve, persist)
                }
            }
            val response = Socket(loopback, server.localPort).use { it.getInputStream().bufferedReader().readText() }
            handling.get(5, TimeUnit.SECONDS)
            response.substringBefore("\r\n").split(" ")[1].toInt() to JSONObject(response.substringAfter("\r\n\r\n"))
        }
    }

    try {
        val a = customer("a", "1-01-12345-6")
        val b = customer("b", "101123456")
        val results = executor.invokeAll(listOf(a, b).map { row -> Callable { send(row, "on", true) } })
            .map { it.get().first }
        check(results.sorted() == listOf(200, 409))
        check(durable.isEmpty())
        val winner = if (results[0] == 200) a else b
        val loser = if (results[0] == 200) b else a
        val saved = send(winner, "on", false, "event-winner")
        check(saved.first == 200 && saved.second.getString("mutationId") == "event-winner")
        val duplicate = send(loser, "on", false, "event-loser")
        check(duplicate.first == 409 && duplicate.second.getString("code") == "CUSTOMER_DUPLICATE")
        check(duplicate.second.getJSONArray("customerIds").getString(0) == winner.getString("id"))
        val replayed = send(winner, "on", false, "event-winner")
        check(replayed.first == 200 && replayed.second.getString("mutationId") == "event-winner")
        check(durable.size == 1)
        check(send(loser, "off", false, "event-disabled").first == 200)
        val samePhone = customer("phone", "", "1-809-555-0100")
        check(send(samePhone, "on", false, "event-phone").first == 409)
        check(send(samePhone, "off", false, "event-phone-disabled").first == 200)
        val edit = customer(winner.getString("id"), "001-1234567-8")
        check(send(edit, "on", false, "event-edit", editing = true).first == 200)
        check(send(edit, "unknown", false, "unpaired-edit").first == 409)
        val handoff = durable.last().getJSONArray("pendingCustomerMutations")
        check(handoff.getJSONObject(0).getString("id") == "event-winner")
        check(handoff.getJSONObject(handoff.length() - 1).getString("id") == "event-edit")
        println("Customer LAN: concurrent reservations, replay, policy per terminal, company scope and durable handoff passed")
    } finally {
        executor.shutdownNow()
    }
}
