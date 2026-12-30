package com.whalechat.whalechat.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeletionSnapshotAccumulatorTest {
    @Test
    fun outOfOrderPagesCommitCheckpointOnlyWithLastMissingPage() {
        val accumulator = DeletionSnapshotAccumulator()
        val persisted = mutableListOf<DeletionSnapshotBatch>()

        val page2 = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "generation-a", 12, 2, 3, listOf("c")),
            { persisted.add(it) },
        ) as DeletionSnapshotResult.Applied
        assertFalse(page2.completed)
        assertNull(page2.batch.checkpointGeneration)

        val page0 = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "generation-a", 12, 0, 3, listOf("a", "a", "")),
            { persisted.add(it) },
        ) as DeletionSnapshotResult.Applied
        assertFalse(page0.completed)
        assertEquals(listOf("a"), page0.batch.ids)

        val duplicatePage = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "generation-a", 12, 0, 3, listOf("a")),
            { persisted.add(it) },
        )
        assertEquals(DeletionSnapshotResult.Ignored, duplicatePage)

        val finalPage = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "generation-a", 12, 1, 3, listOf("b")),
            { persisted.add(it) },
        ) as DeletionSnapshotResult.Applied
        assertTrue(finalPage.completed)
        assertEquals("generation-a", finalPage.batch.checkpointGeneration)
        assertEquals(12L, finalPage.batch.checkpointSequence)
        assertEquals(3, persisted.size)

        val replay = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "generation-a", 12, 1, 3, listOf("b")),
            { persisted.add(it) },
        )
        assertEquals(DeletionSnapshotResult.Duplicate("snapshot-a", "generation-a", 12), replay)
        val mismatchedReplay = accumulator.apply(
            DeletionSnapshotPage("snapshot-a", "forged-generation", 99, 1, 3, listOf("b")),
        ) { persisted.add(it) }
        assertEquals(DeletionSnapshotResult.Ignored, mismatchedReplay)
        assertEquals(3, persisted.size)
    }

    @Test
    fun failedPersistenceDoesNotConsumePageAndCanBeRetried() {
        val accumulator = DeletionSnapshotAccumulator()
        val page = DeletionSnapshotPage("snapshot-b", "generation-b", 1, 0, 1, listOf("deleted-id"))

        try {
            accumulator.apply(page) { throw IllegalStateException("simulated SQLite failure") }
            throw AssertionError("persistence failure must escape")
        } catch (expected: IllegalStateException) {
            assertEquals("simulated SQLite failure", expected.message)
        }

        var committed: DeletionSnapshotBatch? = null
        val result = accumulator.apply(page) { committed = it }
        assertTrue((result as DeletionSnapshotResult.Applied).completed)
        assertEquals(listOf("deleted-id"), committed?.ids)
        assertEquals("generation-b", committed?.checkpointGeneration)
        assertEquals(1L, committed?.checkpointSequence)
    }

    @Test
    fun mismatchedSnapshotMetadataCannotCompleteThePendingSnapshot() {
        val accumulator = DeletionSnapshotAccumulator()
        val first = accumulator.apply(
            DeletionSnapshotPage("snapshot-c", "generation-c", 5, 0, 2, listOf("a")),
        ) {}
        assertFalse((first as DeletionSnapshotResult.Applied).completed)

        val mismatch = accumulator.apply(
            DeletionSnapshotPage("snapshot-c", "generation-c", 6, 1, 2, listOf("b")),
        ) {}
        assertEquals(DeletionSnapshotResult.Ignored, mismatch)

        val last = accumulator.apply(
            DeletionSnapshotPage("snapshot-c", "generation-c", 5, 1, 2, listOf("b")),
        ) {}
        assertTrue((last as DeletionSnapshotResult.Applied).completed)
    }
}
