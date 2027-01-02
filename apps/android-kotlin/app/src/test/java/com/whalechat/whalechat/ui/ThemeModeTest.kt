package com.whalechat.whalechat.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeModeTest {
    @Test
    fun missingOrUnknownModeFollowsSystem() {
        assertEquals("system", ThemeMode.normalize(null))
        assertEquals("system", ThemeMode.normalize(""))
        assertEquals("system", ThemeMode.normalize("sepia"))
    }

    @Test
    fun systemModeUsesSystemDarkFlag() {
        assertTrue(ThemeMode.isDark("system", true))
        assertFalse(ThemeMode.isDark("system", false))
        assertTrue(ThemeMode.isDark(null, true))
    }

    @Test
    fun manualOverrideWinsOverSystem() {
        assertTrue(ThemeMode.isDark("dark", false))
        assertFalse(ThemeMode.isDark("light", true))
    }
}
