package com.whalechat.whalechat.net

import com.whalechat.whalechat.protocol.CalendarItem
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarAlarmsTest {
    @Test
    fun staleAlarmsAreIgnoredWhenItemWasDeletedCompletedOrRescheduled() {
        val item = CalendarItem(id = "reminder", remindAt = 1_000L)
        assertTrue(CalendarAlarms.isCurrentReminder(item, 1_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(null, 1_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(item.copy(done = true), 1_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(item.copy(remindAt = 2_000L), 1_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(item.copy(remindedAt = 900L), 1_000L))
    }

    @Test
    fun snoozedAlarmMustMatchTheCurrentSnoozeDeadline() {
        val snoozed = CalendarItem(
            id = "snoozed",
            remindAt = 1_000L,
            remindedAt = 1_100L,
            snoozeUntil = 2_000L,
        )
        assertTrue(CalendarAlarms.isCurrentReminder(snoozed, 2_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(snoozed, 1_000L))
        assertFalse(CalendarAlarms.isCurrentReminder(snoozed.copy(snoozeUntil = 3_000L), 2_000L))
    }
}
