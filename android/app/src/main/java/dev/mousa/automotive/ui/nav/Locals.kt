package dev.mousa.automotive.ui.nav

import androidx.compose.runtime.staticCompositionLocalOf
import dev.mousa.automotive.AppContainer

val LocalNavigator = staticCompositionLocalOf<Navigator> { error("no Navigator provided") }
val LocalContainer = staticCompositionLocalOf<AppContainer> { error("no AppContainer provided") }
