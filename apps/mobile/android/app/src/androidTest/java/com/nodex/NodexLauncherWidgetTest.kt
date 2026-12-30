package com.nodex

import android.appwidget.AppWidgetManager
import android.content.Intent
import android.content.pm.ShortcutManager
import android.os.Build
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.RemoteViews
import android.widget.TextView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class NodexLauncherWidgetTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext

  @Test fun desktopShortcutsKeepScanFirstAndConsumeOnlyInternalActions() {
    if (Build.VERSION.SDK_INT >= 25) {
      val manager = context.getSystemService(ShortcutManager::class.java)
      assertEquals(listOf("scan", "connect", "disconnect", "more"),
        manager.manifestShortcuts.sortedBy { it.rank }.map { it.id })
    }
    assertFalse(NodexShortcuts.offer(Intent(Intent.ACTION_VIEW)))
    assertFalse(NodexShortcuts.offer(NodexShortcuts.intent(context, "unsupported")))
    assertTrue(NodexShortcuts.offer(NodexShortcuts.intent(context, "scan")))
    assertTrue(NodexShortcuts.offer(NodexShortcuts.intent(context, "disconnect")))
    val scan = checkNotNull(NodexShortcuts.take())
    val disconnect = checkNotNull(NodexShortcuts.take())
    assertEquals("scan", scan.getString("action"))
    assertEquals("disconnect", disconnect.getString("action"))
    assertTrue(scan.getString("id") != disconnect.getString("id"))
    assertNull(NodexShortcuts.take())
  }

  @Test fun bothWidgetSizesOfferPowerNodeAndIndividualRates() {
    val providers = AppWidgetManager.getInstance(context).installedProviders
      .filter { it.provider.packageName == context.packageName }.associateBy { it.provider.className }
    val names = listOf(NodexSmallWidget::class.java.name, NodexMediumWidget::class.java.name)
    instrumentation.runOnMainSync {
      names.forEach { name ->
        val provider = checkNotNull(providers[name])
        val view = RemoteViews(context.packageName, provider.initialLayout).apply(context, FrameLayout(context))
        val modes = if (name == NodexMediumWidget::class.java.name)
          listOf(R.id.widget_rule, R.id.widget_global, R.id.widget_direct) else listOf(R.id.widget_mode)
        val traffic = listOf(R.id.widget_up, R.id.widget_down, R.id.widget_amount_up, R.id.widget_amount_down, R.id.widget_remaining)
        (listOf(R.id.widget_power, R.id.widget_refresh, R.id.widget_node) + traffic + modes).forEach { id ->
          assertNotNull(view.findViewById<android.view.View>(id))
        }
        val medium = name == NodexMediumWidget::class.java.name
        val metrics = context.resources.displayMetrics
        val title = view.findViewById<TextView>(R.id.widget_node)
        val size = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, if (medium) 16f else 14f, metrics)
        assertEquals(size, title.textSize, 1f)
        if (medium) {
          // 读取 RemoteViews 实际展开的布局，检查两个间隔和三个按钮的可点击高度。
          val expectedGap = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 9f, metrics)
          modes.forEachIndexed { index, id ->
            val params = view.findViewById<TextView>(id).layoutParams as ViewGroup.MarginLayoutParams
            if (index > 0) assertEquals(expectedGap, params.marginStart.toFloat(), 1f)
            assertTrue(params.height >= 30 * metrics.density - 1)
          }
        }
      }
    }
    assertEquals("0 B/s", NodexWidgets.speed(0))
    assertTrue(NodexWidgets.speed(1536).endsWith(" KB/s"))
    assertTrue(NodexWidgets.speed(1024 * 1024L).endsWith(" MB/s"))
  }
}
