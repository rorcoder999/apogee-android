# The JavaScript bridge is called by name from the WebView, so R8 must not
# rename or strip anything annotated @JavascriptInterface.
-keepclasseswithmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface
