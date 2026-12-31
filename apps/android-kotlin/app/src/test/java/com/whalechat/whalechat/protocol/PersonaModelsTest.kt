package com.whalechat.whalechat.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PersonaModelsTest {
    private val metaJson = """
        {
          "version": 1,
          "title": "人格选择题",
          "intro": "选一选，生成人格卡",
          "modes": [
            {"id":"simple","label":"简易","description":"快速版","count":2},
            {"id":"detailed","label":"具体","description":"详细版","count":3}
          ],
          "questions": [
            {
              "id": "relationship", "title": "你们是什么关系？", "hint": "选一个", "mode": "both",
              "options": [{"id":"朋友","label":"朋友"},{"id":"同学","label":"同学"},{"id":"恋人","label":"恋人"}],
              "allowCustom": true, "customPlaceholder": "其他关系"
            },
            {
              "id": "tone", "title": "说话风格", "mode": "both", "multi": true, "maxSelect": 2,
              "options": [{"id":"a","label":"温柔"},{"id":"b","label":"毒舌"},{"id":"c","label":"活泼"}]
            },
            {
              "id": "secret", "title": "仅具体题", "mode": "detailed",
              "options": [{"id":"x","label":"X"}], "allowCustom": true
            }
          ],
          "relationshipPresets": ["朋友", "同学", "恋人"]
        }
    """.trimIndent()

    private fun meta(): PersonaQuizMeta =
        PersonaQuizMeta.fromJson(Json.parseToJsonElement(metaJson).jsonObject)!!

    @Test
    fun parsesQuizMetaAndQuestions() {
        val m = meta()
        assertEquals(1, m.version)
        assertEquals("人格选择题", m.title)
        assertEquals("选一选，生成人格卡", m.intro)
        assertEquals(listOf("simple", "detailed"), m.modes.map { it.id })
        assertEquals(listOf("简易", "具体"), m.modes.map { it.label })
        assertEquals(3, m.questions.size)
        val relationship = m.questions[0]
        assertEquals("relationship", relationship.id)
        assertFalse(relationship.multi)
        assertTrue(relationship.allowCustom)
        assertEquals("其他关系", relationship.customPlaceholder)
        val tone = m.questions[1]
        assertTrue(tone.multi)
        assertEquals(2, tone.maxSelect)
        assertEquals(3, tone.options.size)
        assertEquals("温柔", tone.options[0].label)
        assertEquals(listOf("朋友", "同学", "恋人"), m.relationshipPresets)
    }

    @Test
    fun simpleModeUsesBothOnlyAndDetailedUsesAll() {
        val m = meta()
        assertEquals(listOf("relationship", "tone"), m.questionsFor("simple").map { it.id })
        assertEquals(listOf("relationship", "tone", "secret"), m.questionsFor("detailed").map { it.id })
        assertEquals("简易", m.modeLabel("simple"))
        assertEquals("具体", m.modeLabel("detailed"))
        assertEquals("快速版", m.modeDescription("simple"))
    }

    @Test
    fun invalidOrEmptyMetaIsRejectedAndFallbackModesExist() {
        assertNull(PersonaQuizMeta.fromJson(Json.parseToJsonElement("{}").jsonObject))
        assertNull(PersonaQuizMeta.fromJson(Json.parseToJsonElement("{\"questions\":[]}").jsonObject))
        val bare = PersonaQuizMeta.fromJson(
            Json.parseToJsonElement("{\"questions\":[{\"id\":\"q1\",\"title\":\"T\",\"options\":[]}]}").jsonObject,
        )!!
        assertEquals("both", bare.questions[0].mode)
        assertEquals(listOf("simple", "detailed"), bare.resolvedModes().map { it.id })
        assertEquals(1, bare.resolvedModes()[0].count)
        assertEquals(RELATIONSHIP_PRESETS, bare.relationshipPresets)
    }

    @Test
    fun relationshipQuestionPrefersIdThenOptions() {
        val m = meta()
        assertEquals("relationship", m.relationshipQuestion()?.id)
        // 没有约定 id 时按选项覆盖关系预设识别
        val fallback = PersonaQuizMeta(
            questions = listOf(
                PersonaQuizQuestion("q1", "其他", options = listOf(PersonaQuizOption("x", "X"))),
                PersonaQuizQuestion(
                    "q2", "关系",
                    options = listOf(PersonaQuizOption("朋友", "朋友"), PersonaQuizOption("同学", "同学"), PersonaQuizOption("恋人", "恋人")),
                ),
            ),
            relationshipPresets = listOf("朋友", "同学", "恋人"),
        )
        assertEquals("q2", fallback.relationshipQuestion()?.id)
        assertNull(PersonaQuizMeta(questions = listOf(PersonaQuizQuestion("q", "T", options = emptyList()))).relationshipQuestion())
    }

    @Test
    fun prefillsRelationshipIntoPresetOrCustom() {
        val question = meta().relationshipQuestion()!!
        assertEquals(PersonaQuizAnswer(selected = listOf("恋人")), prefillRelationshipAnswer(question, " 恋人 "))
        assertEquals(PersonaQuizAnswer(custom = "闺蜜"), prefillRelationshipAnswer(question, "闺蜜"))
        assertEquals(PersonaQuizAnswer(), prefillRelationshipAnswer(question, "  "))
    }

    @Test
    fun validatesNameQuestionsAndMultiSelectLimit() {
        val m = meta()
        val full = mapOf(
            "relationship" to PersonaQuizAnswer(selected = listOf("朋友")),
            "tone" to PersonaQuizAnswer(selected = listOf("a", "b")),
        )
        assertNull(validatePersonaQuizInput(m, "simple", "小满", full))
        assertTrue(validatePersonaQuizInput(m, "simple", "  ", full)!!.contains("名字"))
        assertTrue(validatePersonaQuizInput(m, "simple", "名".repeat(25), full)!!.contains("24"))
        assertNull(validatePersonaQuizInput(m, "simple", "名".repeat(24), full))
        // 简易模式不要求 detailed 题
        // 详细模式要求 secret 题
        assertTrue(validatePersonaQuizInput(m, "detailed", "小满", full)!!.contains("仅具体题"))
        val detailed = full + ("secret" to PersonaQuizAnswer(custom = "自定义"))
        assertNull(validatePersonaQuizInput(m, "detailed", "小满", detailed))
        // 多选超过 maxSelect
        val tooMany = full + ("tone" to PersonaQuizAnswer(selected = listOf("a", "b", "c")))
        assertTrue(validatePersonaQuizInput(m, "simple", "小满", tooMany)!!.contains("最多选 2 项"))
        // 自定义也算答了题
        val customOnly = mapOf(
            "relationship" to PersonaQuizAnswer(custom = "搭档"),
            "tone" to PersonaQuizAnswer(custom = "随意"),
        )
        assertNull(validatePersonaQuizInput(m, "simple", "小满", customOnly))
        // 空答案
        val empty = mapOf("relationship" to PersonaQuizAnswer(selected = listOf("朋友")))
        assertTrue(validatePersonaQuizInput(m, "simple", "小满", empty)!!.contains("说话风格"))
        assertTrue(validatePersonaQuizInput(m, "simple", "小满", full + ("tone" to PersonaQuizAnswer()))!!.contains("说话风格"))
    }

    @Test
    fun buildsRequestWithOnlyVisibleQuestionsAndNonBlankCustom() {
        val m = meta()
        val answers = mapOf(
            "relationship" to PersonaQuizAnswer(selected = listOf("朋友")),
            "tone" to PersonaQuizAnswer(selected = listOf("a"), custom = "  "),
            "secret" to PersonaQuizAnswer(custom = "详细"),
        )
        val simple = buildPersonaQuizRequest(m, "simple", " 小满 ", answers)
        assertEquals("simple", simple["mode"]?.jsonPrimitive?.content)
        assertEquals("小满", simple["name"]?.jsonPrimitive?.content)
        val simpleAnswers = simple["answers"]!!.jsonObject
        assertEquals(setOf("relationship", "tone"), simpleAnswers.keys)
        val tone = simpleAnswers["tone"]!!.jsonObject
        assertEquals(listOf("a"), tone["selected"]!!.jsonArray.map { it.jsonPrimitive.content })
        assertNull(tone["custom"])
        val detailed = buildPersonaQuizRequest(m, "detailed", "小满", answers)
        val detailedAnswers = detailed["answers"]!!.jsonObject
        assertEquals(setOf("relationship", "tone", "secret"), detailedAnswers.keys)
        assertEquals("详细", detailedAnswers["secret"]!!.jsonObject["custom"]?.jsonPrimitive?.content)
    }

    @Test
    fun parsesGenerateResult() {
        val result = PersonaQuizResult.fromJson(
            Json.parseToJsonElement(
                """{"ok":true,"markdown":"# 小满人格卡","filename":"小满-人格卡.md","name":"小满","relationship":"恋人"}""",
            ).jsonObject,
        )
        assertNotNull(result)
        assertEquals("# 小满人格卡", result!!.markdown)
        assertEquals("小满-人格卡.md", result.filename)
        assertEquals("小满", result.name)
        assertEquals("恋人", result.relationship)
        assertNull(PersonaQuizResult.fromJson(Json.parseToJsonElement("{\"markdown\":\"  \"}").jsonObject))
    }
}
