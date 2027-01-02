package com.whalechat.whalechat.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.whalechat.whalechat.R
import com.whalechat.whalechat.protocol.DEEPSEEK_STATUS_PAGE_URL
import com.whalechat.whalechat.protocol.DeepSeekStatusInfo
import com.whalechat.whalechat.protocol.deepSeekAnnouncement
import com.whalechat.whalechat.protocol.deepSeekBadgeLabel
import com.whalechat.whalechat.protocol.deepSeekBadgeTitle
import com.whalechat.whalechat.protocol.deepSeekStatusState
import com.whalechat.whalechat.protocol.deepSeekToneArgb

/**
 * DeepSeek 服务状态（v2.1.0，Android 等价于桌面徽标 + 公告框）。
 * 图标 res/drawable/ic_status_*.xml 与桌面 apps/desktop-ui/src/assets/deepseek-status 下的 SVG
 * 同几何，由 tools/icons/build_status_icons.py 生成；不用 Emoji。
 */

private fun deepSeekToneColor(state: String, dark: Boolean): Color = Color(deepSeekToneArgb(state, dark))

private fun openDeepSeekStatusPage(context: Context) {
    try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(DEEPSEEK_STATUS_PAGE_URL)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    } catch (_: Exception) {
        // 没有浏览器 / 打不开就忽略，不能影响聊天
    }
}

/** 状态图标：按状态选 ic_status_*（tint 跟随语义色）。 */
@Composable
internal fun DeepSeekStatusIcon(state: String, size: Dp = 13.dp, tint: Color = Color.Unspecified) {
    val res = when (deepSeekStatusState(state)) {
        "operational" -> R.drawable.ic_status_operational
        "degraded" -> R.drawable.ic_status_degraded
        "partial_outage" -> R.drawable.ic_status_partial_outage
        "full_outage" -> R.drawable.ic_status_full_outage
        "maintenance" -> R.drawable.ic_status_maintenance
        else -> R.drawable.ic_status_unknown
    }
    Icon(
        painter = painterResource(res),
        contentDescription = null,
        tint = if (tint == Color.Unspecified) LocalContentColor.current else tint,
        modifier = Modifier.size(size),
    )
}

/** AI 聊天标题旁的状态徽标：点徽标打开官方状态页，右边小按钮手动刷新。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DeepSeekStatusBadge(
    status: DeepSeekStatusInfo,
    refreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = WhaleColors.current
    val dark = colors.bg.luminance() < 0.5f
    val state = status.normalizedState
    val tone = deepSeekToneColor(state, dark)
    val label = deepSeekBadgeLabel(status, refreshing)
    val context = LocalContext.current
    Row(modifier = modifier, verticalAlignment = Alignment.CenterVertically) {
        Surface(
            onClick = { openDeepSeekStatusPage(context) },
            shape = RoundedCornerShape(999.dp),
            color = tone.copy(alpha = 0.12f),
            contentColor = tone,
            border = BorderStroke(1.dp, tone.copy(alpha = 0.36f)),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DeepSeekStatusIcon(state = state, size = 13.dp, tint = tone)
                Spacer(Modifier.width(3.dp))
                Text(
                    text = label,
                    fontSize = 10.sp,
                    lineHeight = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = tone,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
        Spacer(Modifier.width(1.dp))
        Box(
            modifier = Modifier
                .size(24.dp)
                .clip(CircleShape)
                .clickable(enabled = !refreshing) { onRefresh() },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                painter = painterResource(R.drawable.ic_status_refresh),
                contentDescription = "刷新 DeepSeek 服务状态",
                tint = colors.muted,
                modifier = Modifier
                    .size(12.dp)
                    .alpha(if (refreshing) 0.4f else 1f),
            )
        }
    }
}

/**
 * AI 聊天顶部公告框：仅在官方状态非正常或有进行中故障/维护时显示；
 * unknown（失败/过期）不显示，避免误导。整条公告点开官方状态页，右侧可手动刷新。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DeepSeekStatusBanner(
    status: DeepSeekStatusInfo,
    refreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val announcement = deepSeekAnnouncement(status) ?: return
    val colors = WhaleColors.current
    val dark = colors.bg.luminance() < 0.5f
    val tone = deepSeekToneColor(announcement.state, dark)
    val context = LocalContext.current
    Surface(
        onClick = { openDeepSeekStatusPage(context) },
        shape = RoundedCornerShape(10.dp),
        color = tone.copy(alpha = 0.09f).compositeOver(colors.surface),
        border = BorderStroke(1.dp, tone.copy(alpha = 0.34f)),
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 2.dp),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            DeepSeekStatusIcon(state = announcement.state, size = 18.dp, tint = tone)
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = announcement.title,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (announcement.detail.isNotBlank()) {
                    Text(
                        text = announcement.detail,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        color = colors.muted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
            Surface(
                onClick = onRefresh,
                enabled = !refreshing,
                shape = RoundedCornerShape(7.dp),
                color = tone.copy(alpha = 0.12f),
                contentColor = tone,
                border = BorderStroke(1.dp, tone.copy(alpha = 0.42f)),
            ) {
                Text(
                    text = if (refreshing) "刷新中…" else "刷新",
                    fontSize = 11.sp,
                    color = tone,
                    maxLines = 1,
                    softWrap = false,
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                )
            }
            Spacer(Modifier.width(6.dp))
            Text(
                text = "查看状态页",
                fontSize = 11.sp,
                color = colors.muted,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}
