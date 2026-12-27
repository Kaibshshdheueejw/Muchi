# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

-keep class com.naman14.androidlame.** { *; }
-keep class org.concentus.** { *; }
-keep class io.github.jaredmdobson.concentus.** { *; }
-keepclasseswithmembernames,includedescriptorclasses class com.naman14.androidlame.** {
    native <methods>;
}
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
}
-keep class app.muchi.music.MuchiDownloadPlugin { *; }
-keep class app.muchi.music.MuchiAudioPlugin { *; }
-keep class app.muchi.music.MuchiAudioTranscoderTag { *; }
-keep class app.muchi.music.MuchiNativeExtractor { *; }
-keep class app.muchi.music.MuchiNativeExtractor$* { *; }

# Future R8/ProGuard safety for InnerTubeX, QuackJS, NewPipeExtractor, Rhino & Ktor
-keep class com.metrolist.innertubex.** { *; }
-keep class com.metrolist.quackjs.** { *; }
-keep class org.schabi.newpipe.extractor.** { *; }
-keep class org.mozilla.javascript.** { *; }
-keep class org.mozilla.classfile.ClassFileWriter { *; }
-dontwarn org.mozilla.javascript.tools.**
-dontwarn org.mozilla.javascript.commonjs.**
-keep class io.ktor.** { *; }
-dontwarn io.ktor.**
-dontwarn com.metrolist.innertubex.**
-dontwarn com.metrolist.quackjs.**
-dontwarn org.schabi.newpipe.extractor.**
