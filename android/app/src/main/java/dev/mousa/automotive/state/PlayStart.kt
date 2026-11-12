package dev.mousa.automotive.state

import kotlin.random.Random

/**
 * Where a list starts when no song was picked (web main.ts startPlayback): shuffling, a random
 * song; else the top. [shuffle] is the mode the call sets, or the player's own when it sets none.
 */
fun listStartIndex(count: Int, shuffle: Boolean): Int =
    if (shuffle && count > 1) Random.nextInt(count) else 0
