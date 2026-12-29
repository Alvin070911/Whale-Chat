package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

/** 人格选择题（契约 2.2）：GET /persona/quiz 的元数据与提交校验；纯函数，方便单测。 */
data class PersonaQuizOption(val id: String, val label: String)

data class PersonaQuizQuestion(
    val id: String,
    val title: String,
    val hint: String = "",
    /** both=简易和具体都有；detailed=仅具体 */
    val mode: String = "both",
    val multi: Boolean = false,
    val maxSelect: Int = 0,
    val options: List<PersonaQuizOption> = emptyList(),
    val allowCustom: Boolean = false,
    val customPlaceholder: String = "",
)

data class PersonaQuizMode(val id: String, val label: String, val description: String, val count: Int)

data class PersonaQuizMeta(
    val version: Int = 1,
    val title: String = "人格选择题",
    val intro: String = "",
    val modes: List<PersonaQuizMode> = emptyList(),
    val questions: List<PersonaQuizQuestion> = emptyList(),
    val relationshipPresets: List<String> = RELATIONSHIP_PRESETS,
) {
    /** 简易 = 仅 both 题；具体 = 全部题。 */
    fun questionsFor(mode: String): List<PersonaQuizQuestion> =
        if (mode == "detailed") questions else questions.filter { it.mode != "detailed" }

    /** 服务端没给 modes 时兜底出「简易 / 具体」两项。 */
    fun resolvedModes(): List<PersonaQuizMode> = if (modes.isNotEmpty()) modes else listOf(
        PersonaQuizMode("simple", "简易", "快速生成一张人格卡", questionsFor("simple").size),
        PersonaQuizMode("detailed", "具体", "多答几题，人格更细", questionsFor("detailed").size),
    )

    fun modeLabel(mode: String): String =
        resolvedModes().firstOrNull { it.id == mode }?.label ?: if (mode == "detailed") "具体" else "简易"

    fun modeDescription(mode: String): String =
        resolvedModes().firstOrNull { it.id == mode }?.description ?: ""

    /** 关系题：优先 id=relationship（host/task-10 约定），否则按选项覆盖关系预设识别。 */
    fun relationshipQuestion(): PersonaQuizQuestion? {
        if (questions.isEmpty()) return null
        val byId = questions.firstOrNull { q ->
            val id = q.id.lowercase()
            id == "relationship" || id.contains("relationship") || id.contains("relation") || id.contains("关系")
        }
        if (byId != null) return byId
        return questions.firstOrNull { q ->
            val labels = q.options.map { it.label }.toSet()
            val presets = relationshipPresets
            labels.isNotEmpty() && presets.isNotEmpty() &&
                presets.count { it in labels } >= maxOf(2, (q.options.size + 1) / 2)
        }
    }

    companion object {
        fun fromJson(json: JsonObject): PersonaQuizMeta? {
            val questions = (json["questions"] as? JsonArray)
                ?.mapNotNull { parseQuestion(it as? JsonObject ?: return@mapNotNull null) }
                ?: emptyList()
            if (questions.isEmpty()) return null
            val modes = (json["modes"] as? JsonArray)?.mapNotNull { raw ->
                val obj = raw as? JsonObject ?: return@mapNotNull null
                val id = obj.str("id")?.takeIf { it == "simple" || it == "detailed" } ?: return@mapNotNull null
                PersonaQuizMode(
                    id = id,
                    label = obj.str("label") ?: if (id == "detailed") "具体" else "简易",
                    description = obj.str("description") ?: "",
                    count = obj.str("count")?.toIntOrNull() ?: 0,
                )
            } ?: emptyList()
            val presets = (json["relationshipPresets"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { s -> s.isNotEmpty() } }
                ?.takeIf { it.isNotEmpty() } ?: RELATIONSHIP_PRESETS
            return PersonaQuizMeta(
                version = json.str("version")?.toIntOrNull() ?: 1,
                title = json.str("title")?.takeIf { it.isNotBlank() } ?: "人格选择题",
                intro = json.str("intro") ?: "",
                modes = modes,
                questions = questions,
                relationshipPresets = presets,
            )
        }

        private fun parseQuestion(raw: JsonObject): PersonaQuizQuestion? {
            val id = raw.str("id")?.takeIf { it.isNotBlank() } ?: return null
            val title = raw.str("title")?.takeIf { it.isNotBlank() } ?: return null
            val options = (raw["options"] as? JsonArray)?.mapNotNull { item ->
                val obj = item as? JsonObject ?: return@mapNotNull null
                val optionId = obj.str("id")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                val label = obj.str("label")?.takeIf { it.isNotBlank() } ?: optionId
                PersonaQuizOption(optionId, label)
            } ?: emptyList()
            return PersonaQuizQuestion(
                id = id,
                title = title,
                hint = raw.str("hint") ?: "",
                mode = if (raw.str("mode") == "detailed") "detailed" else "both",
                multi = raw.str("multi") == "true",
                maxSelect = raw.str("maxSelect")?.toIntOrNull() ?: 0,
                options = options,
                allowCustom = raw.str("allowCustom") == "true",
                customPlaceholder = raw.str("customPlaceholder") ?: "",
            )
        }
    }
}

data class PersonaQuizAnswer(val selected: List<String> = emptyList(), val custom: String = "") {
    fun isEmpty(): Boolean = selected.isEmpty() && custom.isBlank()

    fun toJson(): JsonObject = buildJsonObject {
        put("selected", JsonArray(selected.map { JsonPrimitive(it) }))
        val extra = custom.trim()
        if (extra.isNotEmpty()) put("custom", JsonPrimitive(extra))
    }
}

data class PersonaQuizResult(
    val markdown: String,
    val filename: String = "",
    val name: String = "",
    val relationship: String = "",
) {
    companion object {
        fun fromJson(json: JsonObject): PersonaQuizResult? {
            val markdown = json.str("markdown")?.takeIf { it.isNotBlank() } ?: return null
            return PersonaQuizResult(
                markdown = markdown,
                filename = json.str("filename") ?: "",
                name = json.str("name") ?: "",
                relationship = json.str("relationship") ?: "",
            )
        }
    }
}

/** 用弹窗里已填的关系预选关系题：命中预设选对应选项，否则填自定义。 */
fun prefillRelationshipAnswer(question: PersonaQuizQuestion, relationship: String): PersonaQuizAnswer {
    val value = relationship.trim()
    if (value.isEmpty()) return PersonaQuizAnswer()
    val option = question.options.firstOrNull { it.label == value || it.id == value }
    if (option != null) return PersonaQuizAnswer(selected = listOf(option.id))
    return if (question.allowCustom) PersonaQuizAnswer(custom = value) else PersonaQuizAnswer()
}

/** 客户端预校验（与 host 规则一致）：返回错误文案；null = 通过。 */
fun validatePersonaQuizInput(
    meta: PersonaQuizMeta,
    mode: String,
    name: String,
    answers: Map<String, PersonaQuizAnswer>,
): String? {
    val cleanName = name.trim()
    if (cleanName.isEmpty()) return "先填一下名字"
    if (cleanName.length > 24) return "名字最多 24 个字"
    if (mode != "simple" && mode != "detailed") return "模式不对"
    val visible = meta.questionsFor(mode)
    if (visible.isEmpty()) return "题库是空的"
    for (q in visible) {
        val answer = answers[q.id]
        if (answer == null || answer.isEmpty()) return "还有题目没选：「" + q.title + "」"
        if (q.multi && q.maxSelect > 0 && answer.selected.size > q.maxSelect) {
            return "「" + q.title + "」最多选 " + q.maxSelect + " 项"
        }
        if (!q.multi && answer.selected.size > 1) return "「" + q.title + "」只能选 1 项"
    }
    return null
}

/** POST /persona/quiz 请求体：只带当前模式可见题的答案。 */
fun buildPersonaQuizRequest(
    meta: PersonaQuizMeta,
    mode: String,
    name: String,
    answers: Map<String, PersonaQuizAnswer>,
): JsonObject = buildJsonObject {
    put("mode", JsonPrimitive(mode))
    put("name", JsonPrimitive(name.trim()))
    val visible = meta.questionsFor(mode)
    put("answers", buildJsonObject {
        for (q in visible) {
            val answer = answers[q.id] ?: continue
            put(q.id, answer.toJson())
        }
    })
}

/** 题目 / 选项里的字符串字段安全取值。 */
private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull
