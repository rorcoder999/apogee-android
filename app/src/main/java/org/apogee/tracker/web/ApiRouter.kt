package org.apogee.tracker.web

import android.net.Uri
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import org.apogee.tracker.data.Station
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * A tiny HTTP surface for a WebView that never leaves the device.
 *
 * The station serves its front end over HTTP; here the same front end is loaded
 * from `assets/`, and it would be easy to reach for a `file://` URL and a
 * JavascriptInterface instead. That would be the wrong shape twice over. A
 * `file://` document has an opaque origin, which disables module scripts, Web
 * Workers and `fetch` -- and the propagation worker is the entire reason this
 * app is fast. And a bridge-shaped API would fork the front end away from the
 * station's.
 *
 * So [WebViewAssetLoader] gives the assets a real https origin, and everything
 * under `/api/` is answered here with the same paths and the same JSON the
 * station serves. The web layer cannot tell the difference, and neither can
 * anything on the network -- these requests never reach it.
 */
class ApiRouter(context: android.content.Context, private val station: Station) {

    private val loader: WebViewAssetLoader = WebViewAssetLoader.Builder()
        .setDomain(DOMAIN)
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
        .build()

    companion object {
        const val DOMAIN = "appassets.androidplatform.net"
        const val ORIGIN = "https://$DOMAIN"
        const val START_URL = "$ORIGIN/assets/www/index.html"
    }

    fun handle(uri: Uri): WebResourceResponse? {
        if (uri.host != DOMAIN) return null
        val path = uri.path ?: return null
        if (!path.startsWith("/api/")) return asset(uri, path)
        return try {
            route(path, uri)
        } catch (e: Exception) {
            json(JSONObject().put("error", e.message ?: "internal error").toString(), 500)
        }
    }

    /**
     * Static assets, with the content type pinned rather than guessed.
     *
     * A module script served as anything other than a JavaScript type is
     * refused outright by the engine, and the failure surfaces as a blank page
     * with one line in the console -- so the MIME of `.js` is not something to
     * leave to `guessContentTypeFromName`, whose answer varies by platform.
     */
    private fun asset(uri: Uri, path: String): WebResourceResponse? {
        val response = loader.shouldInterceptRequest(uri) ?: return null
        val expected = when (path.substringAfterLast('.', "").lowercase()) {
            "js", "mjs" -> "text/javascript"
            "css" -> "text/css"
            "json" -> "application/json"
            "html" -> "text/html"
            "svg" -> "image/svg+xml"
            else -> return response
        }
        if (response.mimeType == expected && response.encoding == "utf-8") return response
        return WebResourceResponse(expected, "utf-8", response.data)
    }

    private fun route(path: String, uri: Uri): WebResourceResponse = when {
        path == "/api/time" -> json(
            JSONObject()
                .put("utc_ms", System.currentTimeMillis())
                .put("utc", Station.iso(System.currentTimeMillis()))
                // The station measures the browser's clock against its own,
                // because 3 s of client error is ~22 km for a LEO satellite.
                // Here they are the same clock, so the offset is exactly zero
                // and the UI says so rather than implying a measurement.
                .put("source", "device")
                .toString()
        )

        path == "/api/catalog/bundle" -> json(station.bundleJson())

        path == "/api/catalog/stats" -> json(station.statsJson().toString())

        path == "/api/catalog/refresh" -> {
            val force = uri.getBooleanQueryParameter("force", false)
            station.refresh(force)
            json(JSONObject().put("started", true).put("forced", force).toString())
        }

        path == "/api/catalog/satcat" -> {
            station.refreshSatcat()
            json(JSONObject().put("started", true).toString())
        }

        path == "/api/observers" -> json(station.prefs.observerJson().toString())

        path == "/api/debris/summary" -> json(station.debrisSummaryJson().toString())

        path == "/api/debris/reentry" -> json(
            JSONObject()
                .put("objects", station.reentryWatchJson(
                    uri.getQueryParameter("limit")?.toIntOrNull() ?: 40))
                .put("note", Station.DEBRIS_NOTE)
                .toString()
        )

        path.startsWith("/api/satellite/") -> {
            val id = path.removePrefix("/api/satellite/").toIntOrNull()
            val obj = id?.let { station.satelliteJson(it) }
            if (obj == null) json(JSONObject().put("error", "not found").toString(), 404)
            else json(obj.toString())
        }

        else -> json(JSONObject().put("error", "no such endpoint").toString(), 404)
    }

    private fun json(body: String, status: Int = 200): WebResourceResponse =
        response("application/json", ByteArrayInputStream(body.toByteArray()), status)

    private fun response(mime: String, stream: InputStream, status: Int): WebResourceResponse {
        val headers = mapOf(
            "Cache-Control" to "no-store",
            "X-Content-Type-Options" to "nosniff",
        )
        return WebResourceResponse(
            mime, "utf-8", status,
            if (status == 200) "OK" else "ERROR", headers, stream
        )
    }
}
