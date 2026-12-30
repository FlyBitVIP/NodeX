package com.nodex

import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetAddress
import java.net.InetSocketAddress

class NodexTrafficApplicationsTest {
  @Test fun tcpAndUdpUseTheOriginalEndpoints() {
    for ((protocol, addresses) in listOf(
      6 to ("198.18.0.1" to "198.18.8.9"),
      17 to ("fdfe:dcba:9876::1" to "2001:db8::1"),
    )) {
      val local = InetSocketAddress(InetAddress.getByName(addresses.first), 54123)
      val remote = InetSocketAddress(InetAddress.getByName(addresses.second), 443)
      val resolver = NodexTrafficApplications(
        owner = {actual, source, target ->
          assertEquals(protocol, actual)
          assertEquals(local, source)
          assertEquals(remote, target)
          10001
        },
        packages = {uid -> assertEquals(10001, uid); arrayOf("com.example.browser")},
        label = {"浏览器"},
        now = {0L},
      )
      assertEquals("com.example.browser\n浏览器",
        resolver.lookup(protocol, local.address.address, local.port, remote.address.address, remote.port))
    }
  }

  @Test fun missingPermissionOrAmbiguousUidNeverReusesAnEarlierResult() {
    var uid = 10001
    var names: Array<String>? = arrayOf("com.example.one")
    var now = 0L
    var loads = 0
    val resolver = NodexTrafficApplications(
      owner = {_, _, _ -> if (uid == -2) throw SecurityException() else uid},
      packages = {names},
      label = {name -> loads++; "App $name"},
      now = {now},
    )
    fun lookup() = resolver.lookup(6, byteArrayOf(10, 0, 0, 1), 54321, byteArrayOf(1, 1, 1, 1), 443)
    repeat(10) {assertEquals("com.example.one\nApp com.example.one", lookup())}
    assertEquals(1, loads)
    uid = -1
    assertEquals("", lookup())
    uid = -2
    assertEquals("", lookup())
    uid = 10001
    names = null
    assertEquals("", lookup())
    names = arrayOf("com.example.one", "com.example.two")
    assertEquals("", lookup())
    names = arrayOf("com.example.two")
    assertEquals("com.example.two\nApp com.example.two", lookup())
    assertEquals(2, loads)
    now = 60_000L
    assertEquals("com.example.two\nApp com.example.two", lookup())
    assertEquals(3, loads)
  }
}
