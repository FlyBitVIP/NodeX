package com.nodex

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException

/** 旧 WebView 的默认存储只能交给一个订阅，重启、切换页面或导入配置时都不能重新分配。 */
internal object LegacyPortalPartition {
  @Synchronized
  fun claim(context: Context, partition: String): Boolean {
    val file = AtomicFile(File(context.noBackupFilesDir, "portal-webview-owner"))
    val requested = partition.toByteArray(Charsets.US_ASCII)
    val owner = try {
      file.readFully()
    } catch (failure: FileNotFoundException) {
      if (file.baseFile.exists()) throw failure
      null
    }
    if (owner != null) return owner.contentEquals(requested)

    // 必须先把归属写入磁盘，再允许加载网页。保存失败时不能让网页把登录态写进默认存储。
    val output = file.startWrite()
    try {
      output.write(requested)
      output.fd.sync()
    } catch (failure: IOException) {
      file.failWrite(output)
      throw failure
    }
    file.finishWrite(output)
    check(file.readFully().contentEquals(requested)) { "用户中心存储分区未能保存" }
    return true
  }
}
