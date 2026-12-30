package com.nodex

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NodexTileTest {
  @Test fun appAccessRollbackOnlyClearsWidgetWhenOldTunnelIsLost() {
    val before = NodexTileState.status().running
    try {
      NodexTileState.setRunning(true)
      var cleanup = 0
      restoreAppAccessTunnel({}) {cleanup++}
      assertTrue(NodexTileState.status().running)
      assertEquals(0, cleanup)
      val lost = runCatching {
        restoreAppAccessTunnel({error("模拟系统收回网卡")}) {cleanup++}
      }.exceptionOrNull()
      assertEquals("APP_ACCESS_RESTORE_FAILED", (lost as BridgeFailure).code)
      assertFalse(NodexTileState.status().running)
      assertEquals(1, cleanup)
    } finally {
      NodexTileState.setRunning(before)
    }
  }

  /** 旧 JS 在撤权或超时后仍可能回调；它既不能二次启动，也不能结束新任务。 */
  @Test fun lateTaskCannotStartOrReleaseItsReplacement() {
    val context = InstrumentationRegistry.getInstrumentation().targetContext
    val first = checkNotNull(NodexTileState.beginStart())
    try {
      assertNull(NodexTileState.beginStart())
      assertTrue(NodexTileState.timeout(context, first))
      val second = checkNotNull(NodexTileState.beginStart())
      try {
        val stale = runCatching { NodexTileState.beginApplying(first) }.exceptionOrNull()
        assertEquals("TILE_CANCELLED", (stale as BridgeFailure).code)
        NodexTileState.finishStart(first)
        assertTrue(NodexTileState.isCurrent(second))
        NodexTileState.beginApplying(second)
        assertFalse(NodexTileState.timeout(context, second))
        assertTrue(NodexTileState.status().busy)
      } finally { NodexTileState.finishStart(second) }
    } finally { NodexTileState.finishStart(first) }
    assertFalse(NodexTileState.status().busy)
  }
}
