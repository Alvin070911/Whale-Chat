package com.whalechat.whalechat.net

/** One page from a generation-bound, ordered host deletion snapshot. */
internal data class DeletionSnapshotPage(
    val snapshotId: String,
    val generation: String,
    val through: Long,
    val page: Int,
    val pages: Int,
    val ids: List<String>,
)

/** The SQLite work required for one accepted page. */
internal data class DeletionSnapshotBatch(
    val ids: List<String>,
    val checkpointGeneration: String?,
    val checkpointSequence: Long?,
)

internal sealed interface DeletionSnapshotResult {
    data object Ignored : DeletionSnapshotResult

    data class Duplicate(
        val snapshotId: String,
        val generation: String,
        val through: Long,
    ) : DeletionSnapshotResult

    data class Applied(
        val batch: DeletionSnapshotBatch,
        val completed: Boolean,
    ) : DeletionSnapshotResult
}

/**
 * Accumulates pages without advancing its in-memory state until the caller's
 * SQLite transaction succeeds. This makes a failed page safe to retry.
 */
internal class DeletionSnapshotAccumulator {
    private var pendingId: String? = null
    private var pendingGeneration: String? = null
    private var pendingThrough: Long? = null
    private var pendingPages = 0
    private val receivedPages = mutableSetOf<Int>()
    private var lastAppliedId: String? = null
    private var lastAppliedGeneration: String? = null
    private var lastAppliedThrough: Long? = null

    fun apply(
        page: DeletionSnapshotPage,
        persist: (DeletionSnapshotBatch) -> Unit,
    ): DeletionSnapshotResult {
        if (page.snapshotId.isBlank() || page.generation.isBlank() ||
            page.through < 0L || page.pages <= 0 || page.page !in 0 until page.pages
        ) return DeletionSnapshotResult.Ignored

        if (page.snapshotId == lastAppliedId) {
            return if (page.generation == lastAppliedGeneration && page.through == lastAppliedThrough) {
                DeletionSnapshotResult.Duplicate(page.snapshotId, page.generation, page.through)
            } else {
                DeletionSnapshotResult.Ignored
            }
        }

        if (pendingId != page.snapshotId) {
            resetPending()
            pendingId = page.snapshotId
            pendingGeneration = page.generation
            pendingThrough = page.through
            pendingPages = page.pages
        }

        if (pendingGeneration != page.generation ||
            pendingThrough != page.through ||
            pendingPages != page.pages ||
            page.page in receivedPages
        ) return DeletionSnapshotResult.Ignored

        val completesAfterThisPage = receivedPages.size + 1 == pendingPages
        val batch = DeletionSnapshotBatch(
            ids = page.ids.asSequence().filter { it.isNotBlank() }.distinct().toList(),
            checkpointGeneration = if (completesAfterThisPage) page.generation else null,
            checkpointSequence = if (completesAfterThisPage) page.through else null,
        )

        // Do not record the page in memory until the database has committed it.
        persist(batch)
        receivedPages.add(page.page)

        val completed = receivedPages.size == pendingPages
        if (completed) {
            lastAppliedId = page.snapshotId
            lastAppliedGeneration = page.generation
            lastAppliedThrough = page.through
            resetPending()
        }
        return DeletionSnapshotResult.Applied(batch, completed)
    }

    private fun resetPending() {
        pendingId = null
        pendingGeneration = null
        pendingThrough = null
        pendingPages = 0
        receivedPages.clear()
    }
}
