package com.whalechat.whalechat.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.whalechat.whalechat.net.WhaleClient
import com.whalechat.whalechat.protocol.LinkCard
import com.whalechat.whalechat.protocol.MessageSegment
import com.whalechat.whalechat.protocol.findLinkRanges

/**
 * text 消息的 segments 渲染：文字段 / 链接卡片按顺序放进同一个气泡。
 * 文字-卡片-文字 三行；开头/结尾 URL 只有两行；空文字段不显示。
 * 图片全部走 client.mediaUrl + Authorization（和 ImageBubble 一样），不直接访问外网。
 */
@Composable
internal fun LinkSegmentsBubble(segments: List<MessageSegment>, client: WhaleClient, ink: Color) {
    val scale = Whale.prefs.fontScale
    val blocks = remember(segments) {
        segments.mapNotNull { segment ->
            when (segment) {
                is MessageSegment.Text -> segment.text.trim().takeIf { it.isNotEmpty() }?.let { MessageSegment.Text(it) }
                is MessageSegment.Link -> segment
            }
        }
    }
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        blocks.forEach { segment ->
            when (segment) {
                is MessageSegment.Text -> SegmentText(segment.text, ink, scale)
                is MessageSegment.Link -> LinkCardView(segment.card, client)
            }
        }
    }
}

/** 文字段；抓取失败留在文字里的 URL 也能点开（带下划线，点击走系统浏览器）。 */
@Composable
private fun SegmentText(text: String, ink: Color, scale: Float) {
    val context = LocalContext.current
    val annotated = remember(text, ink, context) {
        val ranges = findLinkRanges(text)
        buildAnnotatedString {
            if (ranges.isEmpty()) {
                append(text)
            } else {
                var cursor = 0
                for (range in ranges) {
                    val start = maxOf(range.start, cursor).coerceAtMost(text.length)
                    val end = range.end.coerceAtMost(text.length)
                    if (start > cursor) append(text.substring(cursor, start))
                    if (end > start) {
                        val href = range.href
                        withLink(
                            LinkAnnotation.Url(
                                url = href,
                                styles = TextLinkStyles(
                                    style = SpanStyle(color = ink, textDecoration = TextDecoration.Underline),
                                ),
                                linkInteractionListener = LinkInteractionListener { openLink(context, href) },
                            ),
                        ) {
                            append(text.substring(start, end))
                        }
                    }
                    cursor = maxOf(cursor, end)
                }
                if (cursor < text.length) append(text.substring(cursor))
            }
        }
    }
    Text(
        text = annotated,
        color = ink,
        fontSize = (14f * scale).sp,
        lineHeight = (21f * scale).sp,
    )
}

@Composable
private fun LinkCardView(card: LinkCard, client: WhaleClient) {
    val context = LocalContext.current
    val colors = cardColors()
    val brand = remember(card) { brandFor(card) }
    val shape = RoundedCornerShape(12.dp)
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.background)
            .border(1.dp, colors.border, shape)
            .clickable(onClickLabel = "打开链接", role = Role.Button) { openLink(context, card.url) },
    ) {
        when (card.kind) {
            "video" -> VideoCard(card, client, brand, colors)
            "repo" -> RepoCard(card, client, brand, colors)
            "music" -> MusicCard(card, client, brand, colors)
            "social" -> SocialCard(card, client, brand, colors)
            "discord" -> DiscordCard(card, client, brand, colors)
            else -> CompactCard(card, client, brand, colors)
        }
    }
}

// ---------------- 卡片模板（参考微信） ----------------

/** 微信式紧凑卡：web / ai。无图时文字占满整行；有图时右侧 64×64 缩略图。 */
@Composable
private fun CompactCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = displayTitle(card, brand),
                color = colors.title,
                fontSize = 14.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val desc = cleanDescription(card)
            if (desc.isNotEmpty()) {
                Spacer(Modifier.height(3.dp))
                Text(
                    text = desc,
                    color = colors.body,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(6.dp))
            SiteFooter(card, brand, client, colors)
        }
        if (!card.imageMediaId.isNullOrBlank()) {
            Spacer(Modifier.width(9.dp))
            MediaImage(
                mediaId = card.imageMediaId,
                client = client,
                modifier = Modifier.size(64.dp).clip(RoundedCornerShape(8.dp)),
            ) { BrandBadge(brand, 64.dp, 8.dp) }
        }
    }
}

/** 视频卡：顶部 16:9 封面 + 播放角标，下面标题 / author · duration · stats / 站点行。 */
@Composable
private fun VideoCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    Column(Modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f)) {
            MediaImage(
                mediaId = card.imageMediaId,
                client = client,
                modifier = Modifier.matchParentSize(),
            ) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(Brush.linearGradient(listOf(brand.color, brand.color.copy(alpha = 0.62f)))),
                )
            }
            PlayBadge(Modifier.align(Alignment.Center), diameter = 44.dp)
        }
        Column(Modifier.padding(horizontal = 10.dp, vertical = 9.dp)) {
            Text(
                text = displayTitle(card, brand),
                color = colors.title,
                fontSize = 14.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val meta = videoMeta(card)
            if (meta.isNotEmpty()) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = meta,
                    color = colors.meta,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(6.dp))
            SiteFooter(card, brand, client, colors)
        }
    }
}

/** GitHub 仓库卡：owner 头像 + owner/repo，描述、stats、站点行。 */
@Composable
private fun RepoCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            MediaImage(
                mediaId = card.avatarMediaId,
                client = client,
                modifier = Modifier.size(36.dp).clip(RoundedCornerShape(8.dp)),
            ) { BrandBadge(brand, 36.dp, 8.dp) }
            Spacer(Modifier.width(9.dp))
            Text(
                text = card.title.trim().ifBlank { card.author.trim() }.ifBlank { displayTitle(card, brand) },
                color = colors.title,
                fontSize = 14.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        val desc = cleanDescription(card)
        if (desc.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = desc,
                color = colors.body,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        val stats = displayStats(card)
        if (stats.isNotEmpty()) {
            Spacer(Modifier.height(5.dp))
            Text(
                text = stats.joinToString(" · "),
                color = colors.meta,
                fontSize = 11.sp,
                lineHeight = 15.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(7.dp))
        SiteFooter(card, brand, client, colors)
    }
}

/** 网易云音乐卡：左 72×72 封面（带播放角标），右侧歌名 / 歌手 / stats / 站点行。 */
@Composable
private fun MusicCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(Modifier.size(72.dp).clip(RoundedCornerShape(8.dp))) {
            MediaImage(
                mediaId = card.imageMediaId,
                client = client,
                modifier = Modifier.matchParentSize(),
            ) { BrandBadge(brand, 72.dp, 8.dp) }
            PlayBadge(Modifier.align(Alignment.BottomEnd).padding(4.dp), diameter = 22.dp)
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = displayTitle(card, brand),
                color = colors.title,
                fontSize = 14.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val author = card.author.trim()
            if (author.isNotEmpty()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = author,
                    color = colors.body,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val stats = displayStats(card)
            if (stats.isNotEmpty()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = stats.joinToString(" · "),
                    color = colors.meta,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(6.dp))
            SiteFooter(card, brand, client, colors)
        }
    }
}

/** X 社交卡：author + @handle 标题行、description 正文（最多 4 行）、stats、站点行；可带右侧图。 */
@Composable
private fun SocialCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    val author = card.author.trim()
    val handle = xHandle(card)
    val heading = author
        .ifBlank { card.title.trim() }
        .ifBlank { brand.name.orEmpty() }
        .ifBlank { card.siteName.trim() }
        .ifBlank { card.domain.trim() }
        .ifBlank { "X" }
    val handleLine = handle?.takeIf { !heading.contains(it, ignoreCase = true) }
    val desc = cleanDescription(card)
    val body = desc.ifBlank {
        val title = card.title.trim()
        if (title.isNotEmpty() && title != heading && title != handle) title else ""
    }
    val stats = displayStats(card)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                MediaImage(
                    mediaId = card.avatarMediaId,
                    client = client,
                    modifier = Modifier.size(30.dp).clip(CircleShape),
                ) { BrandBadge(brand, 30.dp, 15.dp) }
                Spacer(Modifier.width(7.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        text = heading,
                        color = colors.title,
                        fontSize = 13.sp,
                        lineHeight = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (handleLine != null) {
                        Text(
                            text = handleLine,
                            color = colors.meta,
                            fontSize = 11.sp,
                            lineHeight = 14.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            if (body.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    text = body,
                    color = colors.body,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (stats.isNotEmpty()) {
                Spacer(Modifier.height(5.dp))
                Text(
                    text = stats.joinToString(" · "),
                    color = colors.meta,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(6.dp))
            SiteFooter(card, brand, client, colors)
        }
        if (!card.imageMediaId.isNullOrBlank()) {
            Spacer(Modifier.width(8.dp))
            MediaImage(
                mediaId = card.imageMediaId,
                client = client,
                modifier = Modifier.size(64.dp).clip(RoundedCornerShape(8.dp)),
            ) { BrandBadge(brand, 64.dp, 8.dp) }
        }
    }
}

/** Discord 邀请卡：左图标/封面（44×44），右标题、description、stats、站点行。 */
@Composable
private fun DiscordCard(card: LinkCard, client: WhaleClient, brand: Brand, colors: CardColors) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
        verticalAlignment = Alignment.Top,
    ) {
        if (!card.imageMediaId.isNullOrBlank()) {
            MediaImage(
                mediaId = card.imageMediaId,
                client = client,
                modifier = Modifier.size(44.dp).clip(RoundedCornerShape(10.dp)),
            ) { BrandBadge(brand, 44.dp, 10.dp) }
        } else {
            SiteIcon(card, brand, client, 44.dp, 10.dp)
        }
        Spacer(Modifier.width(9.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = displayTitle(card, brand),
                color = colors.title,
                fontSize = 14.sp,
                lineHeight = 19.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val desc = cleanDescription(card)
            if (desc.isNotEmpty()) {
                Spacer(Modifier.height(3.dp))
                Text(
                    text = desc,
                    color = colors.body,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val stats = displayStats(card)
            if (stats.isNotEmpty()) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = stats.joinToString(" · "),
                    color = colors.meta,
                    fontSize = 11.sp,
                    lineHeight = 15.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.height(6.dp))
            SiteFooter(card, brand, client, colors)
        }
    }
}

// ---------------- 公共小件 ----------------

/** 底部站点行：[favicon/品牌徽标] 站点名 · 域名。 */
@Composable
private fun SiteFooter(card: LinkCard, brand: Brand, client: WhaleClient, colors: CardColors) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        SiteIcon(card, brand, client, 16.dp, 4.dp)
        Spacer(Modifier.width(5.dp))
        Text(
            text = siteLabel(card, brand),
            color = colors.meta,
            fontSize = 10.sp,
            lineHeight = 14.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

/** 站点图标：优先 favicon（mediaId），没有/加载失败用品牌色首字母徽标。 */
@Composable
private fun SiteIcon(card: LinkCard, brand: Brand, client: WhaleClient, size: Dp, corner: Dp) {
    val context = LocalContext.current
    val mediaId = card.faviconMediaId
    var failed by remember(mediaId) { mutableStateOf(false) }
    Box(
        modifier = Modifier.size(size).clip(RoundedCornerShape(corner)),
        contentAlignment = Alignment.Center,
    ) {
        BrandBadge(brand, size, corner)
        if (!mediaId.isNullOrBlank() && !failed) {
            AsyncImage(
                model = imageRequest(context, client, mediaId),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                onError = { failed = true },
                modifier = Modifier.matchParentSize(),
            )
        }
    }
}

/** 品牌色徽标（离线兜底）：bilibili#fb7299(B) / github#24292f(GH) / netease#e60026(♪) … */
@Composable
private fun BrandBadge(brand: Brand, size: Dp, corner: Dp = 6.dp) {
    val shape = RoundedCornerShape(corner)
    val shown = if (brand.label.length > 1 && size < 20.dp) brand.label.take(1) else brand.label
    val fontSize = with(LocalDensity.current) {
        (size * if (shown.length > 1) 0.36f else 0.48f).toSp()
    }
    Box(
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(brand.color)
            .border(1.dp, Color.White.copy(alpha = 0.14f), shape),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = shown,
            color = Color.White,
            fontSize = fontSize,
            lineHeight = fontSize,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
        )
    }
}

/**
 * 固定尺寸/比例的媒体盒：先铺品牌徽标/渐变占位，图片加载成功后覆盖；
 * 没有 mediaId 或加载失败时占位保留，不会出现裂图/空白/布局跳动。
 */
@Composable
private fun MediaImage(
    mediaId: String?,
    client: WhaleClient,
    modifier: Modifier,
    contentScale: ContentScale = ContentScale.Crop,
    placeholder: @Composable () -> Unit,
) {
    val context = LocalContext.current
    var failed by remember(mediaId) { mutableStateOf(false) }
    Box(modifier, contentAlignment = Alignment.Center) {
        placeholder()
        if (!mediaId.isNullOrBlank() && !failed) {
            AsyncImage(
                model = imageRequest(context, client, mediaId),
                contentDescription = null,
                contentScale = contentScale,
                onError = { failed = true },
                modifier = Modifier.matchParentSize(),
            )
        }
    }
}

/** 播放三角徽标：Canvas 画，避免 ▶ 在不同字体下变 emoji。 */
@Composable
private fun PlayBadge(modifier: Modifier = Modifier, diameter: Dp = 44.dp) {
    Box(
        modifier = modifier
            .size(diameter)
            .clip(CircleShape)
            .background(Color.Black.copy(alpha = 0.44f)),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(
            Modifier
                .size(width = diameter * 0.28f, height = diameter * 0.32f)
                .offset(x = diameter * 0.03f),
        ) {
            val w = size.width
            val h = size.height
            val path = Path().apply {
                moveTo(w * 0.12f, 0f)
                lineTo(w, h / 2f)
                lineTo(w * 0.12f, h)
                close()
            }
            drawPath(path, Color.White)
        }
    }
}

// ---------------- 配色 / 品牌 / 文案 ----------------

private data class CardColors(
    val background: Color,
    val border: Color,
    val title: Color,
    val body: Color,
    val meta: Color,
)

/** 卡片自己一套配色（放在粉色/蓝色气泡里也要清晰；深色比气泡略亮）。 */
@Composable
private fun cardColors(): CardColors =
    if (Whale.darkState.value) {
        CardColors(
            background = Color(0xFF24262D),
            border = Color(0xFF363A44),
            title = Color(0xFFF2F3F5),
            body = Color(0xFFC4C9D2),
            meta = Color(0xFFA3A9B5),
        )
    } else {
        CardColors(
            background = Color(0xFFFFFFFF),
            border = Color(0xFFE3E5E8),
            title = Color(0xFF18191C),
            body = Color(0xFF5C6169),
            meta = Color(0xFF6F7580),
        )
    }

private data class Brand(val color: Color, val label: String, val name: String? = null)

private val SITE_BRANDS: Map<String, Brand> = mapOf(
    "bilibili" to Brand(Color(0xFFFB7299), "B", "哔哩哔哩"),
    "github" to Brand(Color(0xFF24292F), "GH", "GitHub"),
    "netease" to Brand(Color(0xFFE60026), "♪", "网易云音乐"),
    "youtube" to Brand(Color(0xFFFF0033), "▶", "YouTube"),
    "x" to Brand(Color(0xFF0F1419), "X", "X"),
    "discord" to Brand(Color(0xFF5865F2), "D", "Discord"),
    "chatgpt" to Brand(Color(0xFF10A37F), "AI", "ChatGPT"),
    "claude" to Brand(Color(0xFFD97757), "C", "Claude"),
    "grok" to Brand(Color(0xFF111111), "G", "Grok"),
    "gemini" to Brand(Color(0xFF4285F4), "✦", "Gemini"),
    "workbuddy" to Brand(Color(0xFF2B6FFF), "W", "WorkBuddy"),
)

/** 主机没给 siteId 时的域名兜底（和 host link-url.ts 的 SITE_LIST 对齐）。 */
private val DOMAIN_BRANDS: List<Pair<String, String>> = listOf(
    "bilibili.com" to "bilibili",
    "bilibili.tv" to "bilibili",
    "b23.tv" to "bilibili",
    "github.com" to "github",
    "githubusercontent.com" to "github",
    "music.163.com" to "netease",
    "163cn.tv" to "netease",
    "youtube.com" to "youtube",
    "youtu.be" to "youtube",
    "youtube-nocookie.com" to "youtube",
    "x.com" to "x",
    "twitter.com" to "x",
    "discord.com" to "discord",
    "discord.gg" to "discord",
    "discordapp.com" to "discord",
    "chatgpt.com" to "chatgpt",
    "chat.openai.com" to "chatgpt",
    "claude.ai" to "claude",
    "grok.com" to "grok",
    "x.ai" to "grok",
    "gemini.google.com" to "gemini",
    "gemini.google" to "gemini",
    "workbuddy.cn" to "workbuddy",
    "workbuddy.ai" to "workbuddy",
)

private val FALLBACK_BRAND_COLORS: List<Color> = listOf(
    Color(0xFF5B8DEF),
    Color(0xFF8B5CF6),
    Color(0xFF14B8A6),
    Color(0xFFF59E0B),
    Color(0xFFEF4444),
    Color(0xFFEC4899),
    Color(0xFF0EA5E9),
    Color(0xFF22C55E),
)

private fun brandFor(card: LinkCard): Brand {
    val siteId = card.siteId?.trim()?.lowercase()
    SITE_BRANDS[siteId]?.let { return it }
    val host = card.domain.trim().lowercase().removePrefix("www.")
    if (host.isNotEmpty()) {
        for ((domain, id) in DOMAIN_BRANDS) {
            if (host == domain || host.endsWith("." + domain)) {
                SITE_BRANDS[id]?.let { return it }
            }
        }
    }
    val key = host.ifBlank { card.siteName.trim() }
    val initial = key.removePrefix("www.").trim().firstOrNull()
        ?.let { ch -> if (ch.isLetter()) ch.uppercaseChar().toString() else "?" }
        ?: "?"
    val index = (key.hashCode() and 0x7fffffff) % FALLBACK_BRAND_COLORS.size
    return Brand(FALLBACK_BRAND_COLORS[index], initial)
}

private fun displayTitle(card: LinkCard, brand: Brand): String {
    val title = card.title.trim()
    if (title.isNotEmpty()) return title
    val site = card.siteName.trim().ifBlank { brand.name.orEmpty() }.ifBlank { card.domain.trim() }
    return if (site.isNotEmpty()) "在 " + site + " 上查看" else "查看链接"
}

private fun siteLabel(card: LinkCard, brand: Brand): String {
    val name = card.siteName.trim().ifBlank { brand.name.orEmpty() }.ifBlank { card.domain.trim() }
    val domain = card.domain.trim()
    return if (domain.isNotEmpty() && !domain.equals(name, ignoreCase = true)) name + " · " + domain else name
}

private fun cleanDescription(card: LinkCard): String {
    val desc = card.description.trim()
    return if (desc == "-" || desc == "—" || desc == "–") "" else desc
}

private fun displayStats(card: LinkCard): List<String> =
    card.stats.map { it.trim() }.filter { it.isNotEmpty() }.take(4)

private fun videoMeta(card: LinkCard): String = buildList {
    if (card.author.isNotBlank()) add(card.author.trim())
    if (card.duration.isNotBlank()) add(card.duration.trim())
    addAll(displayStats(card))
}.joinToString(" · ")

private val HANDLE_RE = Regex("(?<![A-Za-z0-9_])@[A-Za-z0-9_]{1,30}")

private fun xHandle(card: LinkCard): String? {
    val haystack = listOf(card.title, card.description, card.author).joinToString(" ")
    return HANDLE_RE.find(haystack)?.value
}

private fun imageRequest(context: Context, client: WhaleClient, mediaId: String): ImageRequest =
    ImageRequest.Builder(context)
        .data(client.mediaUrl(mediaId))
        .addHeader("Authorization", client.authHeader() ?: "")
        .crossfade(true)
        .build()

/** 整卡点击：系统默认浏览器打开；打不开给提示，不崩溃。 */
internal fun openLink(context: Context, url: String) {
    val target = url.trim()
    if (!target.startsWith("http://", ignoreCase = true) && !target.startsWith("https://", ignoreCase = true)) return
    try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    } catch (_: Exception) {
        Toast.makeText(context, "打不开这个链接", Toast.LENGTH_SHORT).show()
    }
}
