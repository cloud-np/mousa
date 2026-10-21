# mousa release rules.
#
# R8 only understands '#' comments: a '//' comment fails the parse with
# "Expected char '-'", and that stays hidden until minification is actually enabled.
#
# The app is pure Kotlin/Compose with kotlinx.serialization, so keep the generated
# serializer machinery. Recent kotlinx.serialization ships consumer rules of its own;
# these are the belt-and-braces version for the models in this app.

-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**

-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keepclasseswithmembers class kotlinx.serialization.json.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# Keep the compiler-generated serializers for our own @Serializable models.
-keep,includedescriptorclasses class dev.mousa.automotive.**$$serializer { *; }
-keepclassmembers class dev.mousa.automotive.** {
    *** Companion;
}
-keepclasseswithmembers class dev.mousa.automotive.** {
    kotlinx.serialization.KSerializer serializer(...);
}
