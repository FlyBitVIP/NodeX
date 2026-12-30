package com.nodex

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.io.ByteArrayOutputStream
import java.util.UUID
import kotlin.math.max

/** 背景图由系统选择器一次授权。只把验证并缩放后的图片保存到应用私有目录。 */
internal class BackgroundImages(private val context: Context) {
  private val directory = File(context.filesDir, "appearance")
  private val managedFile = Regex("bg-[0-9a-f-]{36}\\.(?:png|jpg)")

  fun save(uri: Uri): JSONObject {
    if (uri.scheme != "content") throw BridgeFailure("INVALID_FILE_URI", "请选择系统文件选择器中的图片")
    val name = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      if (it.moveToFirst()) it.getString(0)?.take(200) else null
    }
    val source = context.contentResolver.openInputStream(uri) ?: error("无法读取所选图片")
    return source.use { saveStream(it, name ?: "背景图片") }
  }

  fun backup(uri: String): JSONObject {
    val path = directory.listFiles()?.find {
      it.name.matches(managedFile) && Uri.fromFile(it).toString() == uri && it.isFile &&
        it.canonicalFile == File(directory.canonicalFile, it.name)
    } ?: throw BridgeFailure("BACKGROUND_URI_INVALID", "仅允许读取 Nodex 管理的背景图片")
    val limit = 10 * 1024 * 1024
    if (path.length() !in 1..limit.toLong()) throw BridgeFailure("BACKGROUND_TOO_LARGE", "备份里的背景图片不能超过 10 MiB")
    val bytes = ByteArrayOutputStream()
    path.inputStream().use { input ->
      val chunk = ByteArray(16 * 1024)
      while (true) {
        val size = input.read(chunk)
        if (size < 0) break
        if (bytes.size() + size > limit) throw BridgeFailure("BACKGROUND_TOO_LARGE", "备份里的背景图片不能超过 10 MiB")
        bytes.write(chunk, 0, size)
      }
    }
    if (bytes.size() == 0) throw BridgeFailure("BACKGROUND_INVALID", "背景图片无效")
    return JSONObject().put("base64", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)).put("extension", path.extension)
  }

  internal fun saveStream(source: InputStream, name: String): JSONObject {
    val temp = File.createTempFile("nodex-background-", ".tmp", context.cacheDir)
    try {
      temp.outputStream().use { output ->
        val buffer = ByteArray(32768)
        var total = 0
        while (true) {
          val count = source.read(buffer)
          if (count < 0) break
          total += count
          if (total > 16 * 1024 * 1024) throw BridgeFailure("IMAGE_TOO_LARGE", "请选择小于 16 MiB 的图片")
          output.write(buffer, 0, count)
        }
      }
      val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(temp.path, size)
      if (size.outMimeType !in setOf("image/jpeg", "image/png", "image/webp") || minOf(size.outWidth, size.outHeight) <= 0) {
        throw BridgeFailure("INVALID_IMAGE", "请选择有效的 JPEG、PNG 或 WebP 图片")
      }
      // 按需采样，避免把原始超高分辨率图片完整解码在 RN 和内核共用的进程。
      val longest = max(size.outWidth, size.outHeight)
      val bitmap = if (Build.VERSION.SDK_INT >= 28) {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(temp)) { decoder, info, _ ->
          decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
          val limit = max(info.size.width, info.size.height).coerceAtLeast(2048)
          decoder.setTargetSize(max(1, (info.size.width.toLong() * 2048 / limit).toInt()), max(1, (info.size.height.toLong() * 2048 / limit).toInt()))
        }
      } else {
        var sample = 1
        while (longest / sample > 2048) sample *= 2
        BitmapFactory.decodeFile(temp.path, BitmapFactory.Options().apply { inSampleSize = sample })
          ?: throw BridgeFailure("INVALID_IMAGE", "无法解码所选图片")
      }
      try {
        if (!directory.isDirectory && !directory.mkdirs()) error("无法创建背景图片目录")
        val format = if (bitmap.hasAlpha()) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
        val ext = if (bitmap.hasAlpha()) "png" else "jpg"
        val file = File(directory, "bg-${UUID.randomUUID()}.$ext")
        try {
          file.outputStream().use { if (!bitmap.compress(format, 90, it)) error("无法保存背景图片") }
          return JSONObject().put("uri", Uri.fromFile(file).toString()).put("name", name.take(200))
        } catch (error: Throwable) { file.delete(); throw error }
      } finally { bitmap.recycle() }
    } finally { temp.delete() }
  }

  /** 仅在上层成功写入偏好后清理旧图；任意外部文件及其他应用文件均不进入清理范围。 */
  fun prune(keepUri: String) {
    val owned = directory.listFiles()?.filter { it.isFile && it.name.matches(managedFile) }.orEmpty()
    if (keepUri.isNotEmpty() && owned.none { Uri.fromFile(it).toString() == keepUri }) return
    owned.filter { Uri.fromFile(it).toString() != keepUri }.forEach { it.delete() }
  }
}
