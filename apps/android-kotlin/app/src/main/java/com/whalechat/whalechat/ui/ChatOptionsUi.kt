package com.whalechat.whalechat.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.whalechat.whalechat.protocol.ConversationInfo
import com.whalechat.whalechat.protocol.ConversationLanguages
import com.whalechat.whalechat.protocol.TranslationInfo
import com.whalechat.whalechat.protocol.translationLabel

/** 关系标签：蓝色小方牌，排在名字右边、AI 蓝牌左边（v1.4 契约 1.1 / 6）。 */
@Composable
internal fun RelationBadge(text: String) {
    Surface(
        color = Color(0xFF2F80ED),
        shape = RoundedCornerShape(4.dp),
        modifier = Modifier.widthIn(max = 76.dp),
    ) {
        Text(
            text,
            color = Color.White,
            fontSize = 9.5.sp,
            lineHeight = 12.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.5.dp),
        )
    }
}

/** AI 蓝牌。 */
@Composable
internal fun AiBadge() {
    Surface(color = BiliBlue, shape = RoundedCornerShape(4.dp)) {
        Text(
            "AI",
            color = Color.White,
            fontSize = 9.5.sp,
            lineHeight = 12.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 1.5.dp),
        )
    }
}

/** 会话标题：名字 + 关系蓝牌 + AI 蓝牌（列表、聊天顶部、联系人共用）。 */
@Composable
internal fun ConversationTitleRow(
    conversation: ConversationInfo?,
    fallbackTitle: String = "聊天",
    fontSize: TextUnit = 14.sp,
    fontWeight: FontWeight = FontWeight.SemiBold,
    color: Color = WhaleColors.current.text,
    modifier: Modifier = Modifier,
    /** 可选的尾部内容（聊天页头用来放 DeepSeek 服务状态徽标；列表 / 通讯录不传）。 */
    trailing: (@Composable () -> Unit)? = null,
) {
    val title = conversation?.title?.takeIf { it.isNotBlank() } ?: fallbackTitle
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Start,
    ) {
        Text(
            title,
            fontSize = fontSize,
            fontWeight = fontWeight,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
        if (conversation != null) {
            val relation = conversation.relationship.trim()
            if (relation.isNotEmpty()) {
                Spacer(Modifier.width(4.dp))
                RelationBadge(relation)
            }
            if (conversation.kind == "ai") {
                Spacer(Modifier.width(4.dp))
                AiBadge()
            }
            if (trailing != null) {
                Spacer(Modifier.width(4.dp))
                trailing()
            }
        }
    }
}

/** 语言小标签：auto 为 null 只显示语言名；否则带「自动翻译 / 手动翻译」。 */
@Composable
internal fun LanguageTag(code: String, auto: Boolean? = null) {
    val colors = WhaleColors.current
    val text = ConversationLanguages.native(code) +
        if (auto == null) "" else " · " + (if (auto) "自动翻译" else "手动翻译")
    Surface(color = colors.surface2, shape = RoundedCornerShape(6.dp)) {
        Text(
            text,
            fontSize = 9.5.sp,
            lineHeight = 12.sp,
            color = colors.muted,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
        )
    }
}

/** 气泡下方的译文块：AI → 中文；我 → 对方语言（仅你可见）；pending / error 状态。 */
@Composable
internal fun TranslationBlock(
    translation: TranslationInfo,
    mine: Boolean,
    conversationLanguage: String,
    modifier: Modifier = Modifier,
) {
    val colors = WhaleColors.current
    val label = translationLabel(mine, translation.lang, conversationLanguage)
    Surface(
        color = colors.surface2.copy(alpha = 0.88f),
        shape = RoundedCornerShape(10.dp),
        modifier = modifier.widthIn(max = 300.dp),
    ) {
        Column(Modifier.padding(horizontal = 9.dp, vertical = 6.dp)) {
            Text(label, fontSize = 9.5.sp, color = colors.muted, fontWeight = FontWeight.Medium)
            Spacer(Modifier.height(2.dp))
            when (translation.status) {
                "ready" -> Text(
                    translation.text,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    color = colors.text,
                )
                "error" -> {
                    val detail = translation.error.trim()
                    Text(
                        "翻译失败" + if (detail.isEmpty()) "" else "：" + detail,
                        fontSize = 12.sp,
                        color = colors.danger,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                else -> Text("翻译中…", fontSize = 12.sp, color = colors.muted)
            }
        }
    }
}

/** 胶囊选择项（关系 / 语言 / 模式 / 选项共用）。 */
@Composable
internal fun ChoiceChip(
    label: String,
    selected: Boolean,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val colors = WhaleColors.current
    Surface(
        color = when {
            selected -> colors.accent
            else -> colors.surface2
        },
        shape = RoundedCornerShape(18.dp),
        modifier = modifier
            .clip(RoundedCornerShape(18.dp))
            .clickable(enabled = enabled) { onClick() },
    ) {
        Text(
            label,
            fontSize = 11.5.sp,
            lineHeight = 15.sp,
            color = when {
                !enabled -> colors.muted.copy(alpha = 0.6f)
                selected -> Color.White
                else -> colors.text
            },
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
        )
    }
}

/** 弹窗里的小工具按钮（上传 .md / 参考模板 / 保存模板 / 人格选择题）。 */
@Composable
internal fun ToolButton(
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = WhaleColors.current
    Surface(
        color = colors.surface2,
        shape = RoundedCornerShape(9.dp),
        modifier = Modifier
            .clip(RoundedCornerShape(9.dp))
            .clickable(enabled = enabled) { onClick() },
    ) {
        Text(
            label,
            fontSize = 11.sp,
            color = if (enabled) colors.text else colors.muted.copy(alpha = 0.7f),
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
        )
    }
}

/** 「聊天信息」页里的入口行。 */
@Composable
internal fun SettingsActionRow(
    title: String,
    subtitle: String = "",
    onClick: () -> Unit,
) {
    val colors = WhaleColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.surface)
            .clickable { onClick() }
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, fontSize = 13.5.sp, fontWeight = FontWeight.Medium, color = colors.text)
            if (subtitle.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(subtitle, fontSize = 10.5.sp, color = colors.muted, lineHeight = 15.sp)
            }
        }
        Text("›", fontSize = 17.sp, color = colors.muted)
    }
}

/** 弹窗里的分组标题。 */
@Composable
internal fun FieldLabel(title: String, hint: String = "") {
    val colors = WhaleColors.current
    Row(verticalAlignment = Alignment.Bottom) {
        Text(title, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = colors.text)
        if (hint.isNotBlank()) {
            Spacer(Modifier.width(6.dp))
            Text(hint, fontSize = 10.sp, color = colors.muted, modifier = Modifier.weight(1f))
        }
    }
}
