# Erasing while somebody files without pause: all measurements

Part of the [fifteenth round](../0.0.4-audit.md#fifteenth-round-three-ways-to-end-an-erasure) of the audit. Script: `benchmark.ts.txt`. Option C as a patch for `9d6b119`: `option-c.patch` (`src-c` is the changed copy).

- **Options.** A: the fifth attempt of D26, as in the pull request. B: the state before it (`dd5fad1`), which gives up after five attempts. C: one attempt, late tickets last.
- **Setup.** 100,000 tickets, 1,000,000 messages, 1,000 tenants, one of them with a tenth of everything besides the contacts that are erased. MySQL has a buffer pool of 128 MB. Servers and requests on one machine with 4 CPUs, one measurement at a time.
- **Others** are eight visitors and agents without pause: a new contact, a ticket of a known one, two kinds of replies. None of it is about the contact, but one files as the contact right before it. Only requests during an erasure are counted. Whoever is held up sends less, so **the percentiles look better than they are.** The longest wait does not have that error.
- **Senders** file for the contact that is erased, without pause.
- **Five runs for each line,** in changing order. "Median / worst" of the five, in ms unless it says s. "Erased" adds all runs: 40 contacts in each run with 20 tickets, otherwise one.
- **What was measured as C** is the first version of the prototype. The patch differs from it in what happens to merged contacts and in repositories that lose the list of tickets. Neither occurs here.
- PostgreSQL ran with its default, `READ COMMITTED`.

**No request of the others failed, in 2,986,979 requests.** Of those that the senders made for the contact itself, some did: with 10,000 tickets and random ids, 54 (A) and 52 (C) waited for more than the 50 s that MySQL allows. With 20 tickets, 10 (A) and 6 (C) ended in a deadlock.

| Tickets | Server | Isolation | Ids | Senders | Option | Erased | Took | p50 | p95 | p99 | Longest |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 0 | A | 200 of 200 | 107 / 260 | 49 / 79 | 83 / 146 | 98 / 169 | 112 / 632 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 0 | C | 200 of 200 | 91 / 182 | 56 / 68 | 85 / 130 | 126 / 191 | 170 / 398 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 1 | A | 200 of 200 | 179 / 246 | 48 / 58 | 80 / 112 | 93 / 132 | 153 / 207 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 1 | B | 1 of 200 | 93 / 121 | 45 / 58 | 75 / 103 | 85 / 124 | 104 / 150 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 1 | C | 200 of 200 | 107 / 196 | 51 / 70 | 78 / 115 | 101 / 133 | 149 / 407 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 2 | A | 200 of 200 | 226 / 385 | 51 / 79 | 90 / 145 | 107 / 185 | 274 / 1.0 s |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 2 | B | 0 of 200 | 149 / 259 | 53 / 86 | 91 / 162 | 108 / 183 | 124 / 719 |
| 20 | MySQL 8.0.46 | READ COMMITTED | random | 2 | C | 200 of 200 | 112 / 179 | 54 / 78 | 83 / 128 | 121 / 199 | 321 / 439 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | A | 200 of 200 | 26 / 46 | 34 / 47 | 51 / 90 | 66 / 136 | 80 / 472 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | C | 200 of 200 | 31 / 40 | 34 / 53 | 54 / 95 | 63 / 145 | 70 / 207 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | A | 200 of 200 | 88 / 130 | 32 / 52 | 51 / 86 | 62 / 107 | 83 / 203 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | B | 5 of 200 | 86 / 125 | 40 / 61 | 72 / 101 | 93 / 130 | 134 / 230 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | C | 200 of 200 | 49 / 52 | 37 / 44 | 59 / 71 | 66 / 78 | 80 / 109 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | A | 200 of 200 | 141 / 167 | 40 / 53 | 70 / 80 | 84 / 98 | 105 / 145 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | B | 0 of 200 | 108 / 147 | 40 / 54 | 71 / 88 | 96 / 313 | 128 / 813 |
| 20 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | C | 200 of 200 | 43 / 58 | 37 / 49 | 54 / 72 | 73 / 80 | 90 / 127 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | A | 200 of 200 | 75 / 94 | 46 / 53 | 160 / 278 | 282 / 353 | 411 / 660 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | C | 200 of 200 | 80 / 95 | 51 / 60 | 146 / 296 | 218 / 355 | 309 / 414 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | A | 200 of 200 | 135 / 175 | 39 / 49 | 101 / 201 | 204 / 322 | 321 / 489 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | B | 3 of 200 | 82 / 115 | 43 / 59 | 115 / 249 | 155 / 304 | 270 / 719 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | C | 200 of 200 | 72 / 93 | 42 / 49 | 125 / 253 | 188 / 307 | 225 / 354 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | A | 200 of 200 | 201 / 233 | 41 / 46 | 157 / 207 | 220 / 316 | 302 / 703 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | B | 0 of 200 | 107 / 149 | 45 / 58 | 113 / 265 | 163 / 326 | 275 / 874 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | C | 200 of 200 | 91 / 106 | 44 / 56 | 132 / 280 | 189 / 584 | 250 / 756 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | A | 200 of 200 | 30 / 34 | 22 / 23 | 70 / 72 | 86 / 124 | 111 / 371 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | C | 200 of 200 | 31 / 37 | 18 / 26 | 62 / 90 | 88 / 161 | 114 / 254 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | A | 200 of 200 | 86 / 104 | 33 / 40 | 57 / 72 | 68 / 127 | 79 / 256 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | B | 2 of 200 | 79 / 87 | 37 / 41 | 61 / 70 | 71 / 109 | 79 / 159 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | C | 200 of 200 | 42 / 47 | 33 / 35 | 47 / 52 | 54 / 191 | 75 / 383 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | A | 200 of 200 | 141 / 147 | 32 / 36 | 68 / 73 | 88 / 103 | 128 / 140 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | B | 0 of 200 | 109 / 137 | 34 / 41 | 60 / 84 | 86 / 117 | 112 / 187 |
| 20 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | C | 200 of 200 | 43 / 57 | 12 / 18 | 62 / 84 | 85 / 108 | 104 / 150 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 0 | A | 200 of 200 | 137 / 163 | 47 / 58 | 100 / 112 | 129 / 310 | 308 / 871 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 0 | C | 200 of 200 | 133 / 143 | 43 / 52 | 85 / 102 | 119 / 135 | 142 / 291 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 1 | A | 200 of 200 | 227 / 260 | 46 / 48 | 98 / 116 | 148 / 170 | 236 / 345 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 1 | B | 0 of 200 | 111 / 118 | 59 / 63 | 103 / 117 | 147 / 202 | 182 / 362 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 1 | C | 200 of 200 | 152 / 178 | 47 / 48 | 83 / 97 | 126 / 132 | 145 / 232 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 2 | A | 200 of 200 | 305 / 370 | 48 / 53 | 117 / 126 | 163 / 194 | 364 / 939 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 2 | B | 0 of 200 | 172 / 188 | 66 / 74 | 133 / 140 | 167 / 170 | 204 / 281 |
| 20 | MySQL 8.4.6 | READ COMMITTED | random | 2 | C | 200 of 200 | 156 / 192 | 47 / 51 | 100 / 109 | 136 / 148 | 185 / 209 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | A | 200 of 200 | 25 / 34 | 28 / 42 | 47 / 66 | 65 / 79 | 72 / 89 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | C | 200 of 200 | 31 / 33 | 36 / 41 | 58 / 62 | 74 / 86 | 83 / 129 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | A | 200 of 200 | 88 / 110 | 34 / 42 | 57 / 69 | 64 / 82 | 79 / 92 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | B | 3 of 200 | 75 / 90 | 35 / 48 | 58 / 70 | 76 / 83 | 100 / 219 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | C | 200 of 200 | 41 / 47 | 32 / 42 | 52 / 64 | 63 / 75 | 74 / 83 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | A | 200 of 200 | 120 / 169 | 35 / 50 | 58 / 80 | 76 / 94 | 114 / 178 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | B | 0 of 200 | 102 / 143 | 38 / 52 | 62 / 86 | 74 / 111 | 105 / 139 |
| 20 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | C | 200 of 200 | 40 / 62 | 34 / 50 | 50 / 76 | 66 / 89 | 78 / 118 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | A | 200 of 200 | 168 / 234 | 45 / 57 | 170 / 420 | 246 / 628 | 406 / 1.1 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | C | 200 of 200 | 166 / 180 | 43 / 61 | 113 / 296 | 222 / 472 | 380 / 1.0 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | A | 200 of 200 | 234 / 398 | 46 / 57 | 120 / 396 | 177 / 652 | 661 / 916 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | B | 1 of 200 | 110 / 135 | 66 / 77 | 143 / 305 | 215 / 522 | 554 / 1.6 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | C | 200 of 200 | 153 / 240 | 43 / 62 | 116 / 286 | 231 / 535 | 308 / 735 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | A | 200 of 200 | 314 / 360 | 46 / 52 | 137 / 324 | 186 / 560 | 422 / 1.3 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | B | 0 of 200 | 162 / 201 | 69 / 84 | 174 / 359 | 456 / 586 | 608 / 1.3 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | C | 200 of 200 | 156 / 205 | 44 / 54 | 152 / 399 | 247 / 595 | 724 / 849 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | A | 200 of 200 | 29 / 39 | 26 / 28 | 76 / 89 | 102 / 123 | 136 / 198 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | C | 200 of 200 | 29 / 35 | 21 / 25 | 67 / 88 | 92 / 111 | 117 / 138 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | A | 200 of 200 | 96 / 113 | 38 / 46 | 71 / 82 | 89 / 99 | 111 / 180 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | B | 3 of 200 | 83 / 91 | 39 / 46 | 69 / 71 | 79 / 340 | 96 / 4.4 s |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | C | 200 of 200 | 45 / 49 | 37 / 43 | 49 / 62 | 70 / 116 | 77 / 229 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | A | 200 of 200 | 146 / 172 | 36 / 46 | 75 / 86 | 89 / 109 | 134 / 354 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | B | 0 of 200 | 131 / 172 | 40 / 52 | 76 / 102 | 96 / 125 | 143 / 214 |
| 20 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | C | 200 of 200 | 47 / 59 | 14 / 18 | 77 / 93 | 90 / 119 | 125 / 156 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | A | 200 of 200 | 23 / 63 | 14 / 25 | 36 / 442 | 49 / 857 | 79 / 1.2 s |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | C | 200 of 200 | 26 / 34 | 14 / 22 | 38 / 160 | 57 / 385 | 97 / 508 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | A | 200 of 200 | 132 / 142 | 12 / 14 | 37 / 54 | 55 / 140 | 161 / 349 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | B | 53 of 200 | 113 / 140 | 12 / 16 | 43 / 70 | 68 / 123 | 132 / 541 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | C | 200 of 200 | 46 / 61 | 13 / 17 | 43 / 101 | 63 / 312 | 94 / 871 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | A | 200 of 200 | 222 / 292 | 11 / 14 | 42 / 47 | 68 / 88 | 260 / 703 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | B | 1 of 200 | 208 / 307 | 11 / 15 | 39 / 64 | 58 / 217 | 246 / 625 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | C | 200 of 200 | 57 / 83 | 11 / 15 | 38 / 51 | 57 / 84 | 92 / 188 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | A | 200 of 200 | 18 / 35 | 12 / 25 | 32 / 61 | 47 / 94 | 63 / 127 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | C | 200 of 200 | 22 / 31 | 16 / 23 | 36 / 56 | 54 / 79 | 91 / 101 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | A | 200 of 200 | 116 / 136 | 12 / 16 | 41 / 53 | 63 / 77 | 111 / 112 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | B | 47 of 200 | 94 / 136 | 13 / 15 | 42 / 47 | 62 / 68 | 98 / 115 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | C | 200 of 200 | 43 / 49 | 14 / 16 | 42 / 59 | 59 / 138 | 90 / 284 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | A | 200 of 200 | 214 / 231 | 11 / 13 | 38 / 44 | 55 / 67 | 106 / 276 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | B | 1 of 200 | 184 / 255 | 10 / 15 | 35 / 52 | 52 / 81 | 135 / 184 |
| 20 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | C | 200 of 200 | 46 / 73 | 11 / 17 | 35 / 51 | 53 / 79 | 78 / 105 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 0 | A | 5 of 5 | 4.9 s / 8.0 s | 41 / 47 | 79 / 98 | 93 / 129 | 103 / 154 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 0 | C | 5 of 5 | 6.5 s / 8.7 s | 44 / 56 | 82 / 112 | 94 / 260 | 112 / 375 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | A | 5 of 5 | 6.4 s / 9.7 s | 40 / 52 | 83 / 111 | 126 / 271 | 138 / 523 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | B | 0 of 5 | 587 / 1.1 s | 36 / 58 | 65 / 117 | 71 / 129 | 74 / 133 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | C | 5 of 5 | 5.5 s / 11.4 s | 41 / 55 | 78 / 115 | 91 / 129 | 104 / 150 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | A | 5 of 5 | 6.2 s / 11.8 s | 41 / 47 | 80 / 111 | 104 / 226 | 142 / 743 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | B | 0 of 5 | 726 / 1.0 s | 37 / 48 | 84 / 97 | 89 / 119 | 96 / 127 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | C | 5 of 5 | 5.9 s / 9.8 s | 40 / 53 | 84 / 106 | 95 / 265 | 133 / 706 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | A | 5 of 5 | 820 / 861 | 23 / 34 | 44 / 56 | 48 / 61 | 51 / 64 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | C | 5 of 5 | 765 / 880 | 29 / 33 | 47 / 52 | 50 / 60 | 62 / 70 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | A | 5 of 5 | 1.1 s / 1.1 s | 26 / 36 | 45 / 68 | 56 / 89 | 66 / 93 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | B | 0 of 5 | 359 / 402 | 27 / 36 | 53 / 55 | 56 / 58 | 57 / 60 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | C | 5 of 5 | 748 / 1.4 s | 26 / 32 | 54 / 62 | 65 / 113 | 73 / 116 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | A | 5 of 5 | 1.1 s / 1.1 s | 25 / 29 | 48 / 56 | 59 / 69 | 70 / 82 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | B | 0 of 5 | 373 / 461 | 29 / 39 | 51 / 68 | 61 / 73 | 61 / 74 |
| 1,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | C | 5 of 5 | 757 / 791 | 24 / 33 | 47 / 67 | 65 / 77 | 74 / 84 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | A | 5 of 5 | 4.4 s / 4.6 s | 37 / 42 | 70 / 82 | 86 / 235 | 232 / 445 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | C | 5 of 5 | 4.1 s / 5.6 s | 34 / 45 | 70 / 82 | 96 / 125 | 255 / 325 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | A | 5 of 5 | 4.7 s / 5.6 s | 30 / 48 | 62 / 84 | 82 / 241 | 301 / 1.2 s |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | B | 0 of 5 | 489 / 671 | 35 / 43 | 76 / 231 | 215 / 297 | 232 / 379 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | C | 5 of 5 | 4.1 s / 7.0 s | 37 / 41 | 73 / 76 | 81 / 91 | 221 / 282 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | A | 5 of 5 | 4.7 s / 7.4 s | 35 / 35 | 67 / 78 | 89 / 239 | 273 / 1.0 s |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | B | 0 of 5 | 622 / 888 | 37 / 41 | 92 / 200 | 265 / 504 | 268 / 505 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | C | 5 of 5 | 4.2 s / 5.2 s | 34 / 43 | 68 / 75 | 82 / 88 | 246 / 344 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | A | 5 of 5 | 825 / 890 | 19 / 21 | 46 / 51 | 56 / 68 | 71 / 78 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | C | 5 of 5 | 787 / 939 | 23 / 29 | 48 / 55 | 54 / 79 | 77 / 96 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | A | 5 of 5 | 1.2 s / 1.3 s | 32 / 33 | 831 / 919 | 842 / 930 | 845 / 932 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | B | 0 of 5 | 374 / 497 | 29 / 39 | 45 / 77 | 50 / 85 | 52 / 88 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | C | 5 of 5 | 918 / 959 | 27 / 31 | 49 / 59 | 55 / 90 | 58 / 104 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | A | 5 of 5 | 1.2 s / 1.3 s | 25 / 37 | 841 / 1.0 s | 847 / 1.0 s | 850 / 1.0 s |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | B | 0 of 5 | 400 / 423 | 25 / 34 | 59 / 74 | 74 / 102 | 82 / 115 |
| 1,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | C | 5 of 5 | 875 / 899 | 20 / 28 | 42 / 53 | 51 / 79 | 89 / 105 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 0 | A | 5 of 5 | 5.8 s / 6.4 s | 35 / 37 | 80 / 83 | 120 / 129 | 144 / 152 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 0 | C | 5 of 5 | 6.1 s / 6.9 s | 39 / 40 | 84 / 94 | 132 / 135 | 147 / 171 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | A | 5 of 5 | 7.0 s / 7.5 s | 37 / 39 | 85 / 97 | 125 / 334 | 147 / 667 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | B | 0 of 5 | 821 / 1.6 s | 45 / 55 | 91 / 453 | 128 / 1.1 s | 131 / 1.1 s |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | C | 5 of 5 | 6.8 s / 7.6 s | 37 / 41 | 85 / 100 | 128 / 386 | 153 / 712 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | A | 5 of 5 | 6.7 s / 7.1 s | 36 / 40 | 84 / 87 | 118 / 130 | 137 / 241 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | B | 0 of 5 | 787 / 822 | 44 / 51 | 86 / 115 | 112 / 136 | 116 / 140 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | C | 5 of 5 | 6.2 s / 6.3 s | 34 / 41 | 83 / 93 | 121 / 155 | 141 / 620 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | A | 5 of 5 | 738 / 927 | 25 / 31 | 49 / 57 | 55 / 154 | 58 / 157 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | C | 5 of 5 | 707 / 777 | 22 / 32 | 36 / 61 | 48 / 72 | 51 / 76 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | A | 5 of 5 | 983 / 1.2 s | 23 / 32 | 40 / 57 | 53 / 65 | 63 / 71 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | B | 0 of 5 | 370 / 441 | 27 / 35 | 51 / 64 | 60 / 70 | 62 / 73 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | C | 5 of 5 | 751 / 796 | 22 / 28 | 41 / 55 | 51 / 67 | 55 / 72 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | A | 5 of 5 | 1000 / 1.1 s | 22 / 28 | 47 / 60 | 55 / 90 | 64 / 99 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | B | 0 of 5 | 364 / 501 | 28 / 44 | 59 / 74 | 62 / 76 | 66 / 79 |
| 1,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | C | 5 of 5 | 697 / 905 | 22 / 35 | 42 / 61 | 50 / 69 | 54 / 71 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | A | 5 of 5 | 6.7 s / 7.0 s | 34 / 41 | 87 / 109 | 134 / 303 | 498 / 794 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | C | 5 of 5 | 6.0 s / 6.3 s | 33 / 35 | 75 / 84 | 124 / 153 | 391 / 877 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | A | 5 of 5 | 7.6 s / 8.8 s | 38 / 44 | 79 / 96 | 141 / 4.0 s | 503 / 4.0 s |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | B | 0 of 5 | 659 / 821 | 39 / 48 | 95 / 114 | 238 / 1.1 s | 345 / 1.2 s |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | C | 5 of 5 | 7.0 s / 8.0 s | 34 / 39 | 95 / 102 | 220 / 463 | 562 / 1.0 s |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | A | 5 of 5 | 6.6 s / 8.4 s | 37 / 54 | 93 / 580 | 235 / 4.8 s | 1.0 s / 4.9 s |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | B | 0 of 5 | 746 / 862 | 40 / 63 | 123 / 283 | 365 / 980 | 439 / 1.0 s |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | C | 5 of 5 | 6.5 s / 7.2 s | 35 / 39 | 86 / 97 | 137 / 342 | 489 / 885 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | A | 5 of 5 | 799 / 908 | 20 / 29 | 49 / 60 | 59 / 80 | 66 / 96 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | C | 5 of 5 | 878 / 1.0 s | 19 / 23 | 44 / 58 | 55 / 72 | 68 / 84 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | A | 5 of 5 | 1.1 s / 1.3 s | 30 / 37 | 742 / 967 | 760 / 974 | 764 / 975 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | B | 0 of 5 | 370 / 443 | 28 / 39 | 48 / 90 | 66 / 96 | 67 / 107 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | C | 5 of 5 | 871 / 877 | 23 / 31 | 48 / 54 | 58 / 78 | 63 / 78 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | A | 5 of 5 | 1.2 s / 1.4 s | 25 / 32 | 835 / 968 | 851 / 976 | 855 / 984 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | B | 0 of 5 | 378 / 538 | 22 / 31 | 57 / 78 | 74 / 102 | 89 / 111 |
| 1,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | C | 5 of 5 | 856 / 991 | 24 / 31 | 52 / 69 | 73 / 89 | 96 / 135 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | A | 5 of 5 | 624 / 797 | 11 / 13 | 28 / 34 | 40 / 51 | 61 / 86 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | C | 5 of 5 | 505 / 768 | 11 / 12 | 28 / 36 | 38 / 47 | 45 / 56 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | A | 5 of 5 | 990 / 1.1 s | 11 / 14 | 30 / 42 | 50 / 97 | 77 / 125 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | B | 1 of 5 | 493 / 811 | 11 / 11 | 32 / 36 | 43 / 62 | 66 / 76 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | C | 5 of 5 | 566 / 729 | 11 / 13 | 30 / 32 | 44 / 58 | 63 / 65 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | A | 5 of 5 | 972 / 1.1 s | 11 / 13 | 30 / 36 | 42 / 51 | 57 / 69 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | B | 0 of 5 | 513 / 546 | 11 / 14 | 34 / 42 | 49 / 57 | 62 / 88 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | C | 5 of 5 | 669 / 848 | 11 / 14 | 37 / 163 | 48 / 415 | 55 / 431 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | A | 5 of 5 | 334 / 421 | 11 / 15 | 33 / 37 | 42 / 50 | 45 / 51 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | C | 5 of 5 | 317 / 439 | 12 / 17 | 31 / 44 | 39 / 66 | 43 / 68 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | A | 5 of 5 | 492 / 773 | 11 / 15 | 31 / 43 | 39 / 57 | 56 / 97 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | B | 3 of 5 | 399 / 458 | 11 / 16 | 30 / 39 | 48 / 54 | 55 / 59 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | C | 5 of 5 | 341 / 394 | 12 / 14 | 32 / 34 | 43 / 57 | 49 / 67 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | A | 5 of 5 | 655 / 865 | 11 / 16 | 33 / 43 | 49 / 64 | 66 / 130 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | B | 0 of 5 | 390 / 575 | 12 / 14 | 31 / 42 | 41 / 62 | 52 / 81 |
| 1,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | C | 5 of 5 | 369 / 402 | 11 / 15 | 28 / 39 | 42 / 54 | 51 / 61 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 0 | A | 5 of 5 | 61.8 s / 71.4 s | 40 / 43 | 84 / 93 | 99 / 114 | 359 / 651 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 0 | C | 5 of 5 | 63.0 s / 67.3 s | 40 / 45 | 84 / 91 | 104 / 118 | 347 / 567 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | A | 5 of 5 | 71.7 s / 73.7 s | 38 / 42 | 85 / 89 | 104 / 136 | 309 / 786 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | B | 0 of 5 | 8.3 s / 9.4 s | 36 / 41 | 86 / 88 | 105 / 125 | 130 / 280 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 1 | C | 5 of 5 | 56.5 s / 79.7 s | 35 / 46 | 79 / 104 | 95 / 126 | 430 / 571 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | A | 5 of 5 | 72.3 s / 86.4 s | 38 / 43 | 85 / 99 | 112 / 124 | 326 / 632 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | B | 0 of 5 | 8.1 s / 10.0 s | 36 / 42 | 100 / 115 | 141 / 174 | 171 / 308 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | random | 2 | C | 5 of 5 | 61.6 s / 68.9 s | 39 / 46 | 82 / 88 | 99 / 108 | 355 / 640 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | A | 5 of 5 | 9.3 s / 10.1 s | 21 / 29 | 43 / 54 | 52 / 71 | 95 / 173 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 0 | C | 5 of 5 | 9.3 s / 10.5 s | 21 / 27 | 43 / 54 | 51 / 63 | 89 / 98 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | A | 5 of 5 | 12.3 s / 15.0 s | 22 / 28 | 45 / 55 | 60 / 65 | 93 / 144 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | B | 1 of 5 | 2.8 s / 12.0 s | 23 / 30 | 44 / 58 | 59 / 67 | 76 / 114 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 1 | C | 5 of 5 | 12.3 s / 16.2 s | 22 / 29 | 50 / 56 | 66 / 105 | 99 / 946 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | A | 5 of 5 | 13.5 s / 14.3 s | 24 / 27 | 55 / 59 | 77 / 78 | 120 / 599 |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | B | 0 of 5 | 3.2 s / 3.5 s | 27 / 34 | 70 / 80 | 89 / 113 | 128 / 1.4 s |
| 10,000 | MySQL 8.0.46 | READ COMMITTED | serial | 2 | C | 5 of 5 | 12.3 s / 12.8 s | 22 / 24 | 46 / 50 | 56 / 62 | 125 / 275 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | A | 5 of 5 | 45.3 s / 59.2 s | 36 / 52 | 79 / 117 | 97 / 156 | 24.3 s / 34.9 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 0 | C | 5 of 5 | 55.0 s / 79.6 s | 38 / 58 | 84 / 120 | 101 / 141 | 15.8 s / 25.6 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | A | 5 of 5 | 59.9 s / 92.3 s | 34 / 45 | 84 / 110 | 101 / 132 | 11.7 s / 32.3 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | B | 0 of 5 | 7.4 s / 12.1 s | 38 / 45 | 88 / 104 | 111 / 126 | 263 / 461 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 1 | C | 5 of 5 | 40.0 s / 60.4 s | 36 / 37 | 74 / 81 | 107 / 493 | 17.6 s / 23.2 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | A | 5 of 5 | 56.1 s / 74.2 s | 33 / 39 | 83 / 89 | 111 / 141 | 14.5 s / 34.8 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | B | 0 of 5 | 7.0 s / 8.1 s | 33 / 54 | 86 / 157 | 153 / 443 | 455 / 793 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | random | 2 | C | 5 of 5 | 50.6 s / 89.4 s | 33 / 40 | 75 / 110 | 90 / 140 | 703 / 7.4 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | A | 5 of 5 | 9.4 s / 11.4 s | 22 / 24 | 47 / 48 | 61 / 64 | 116 / 119 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 0 | C | 5 of 5 | 9.7 s / 11.1 s | 21 / 31 | 44 / 63 | 60 / 85 | 112 / 154 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | A | 5 of 5 | 11.9 s / 14.5 s | 24 / 34 | 50 / 62 | 9.5 s / 11.7 s | 9.5 s / 11.7 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | B | 0 of 5 | 2.9 s / 3.5 s | 25 / 32 | 51 / 61 | 61 / 74 | 69 / 141 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 1 | C | 5 of 5 | 11.9 s / 14.4 s | 20 / 29 | 39 / 55 | 46 / 73 | 88 / 121 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | A | 5 of 5 | 11.9 s / 14.2 s | 22 / 29 | 59 / 74 | 8.8 s / 11.7 s | 9.5 s / 11.7 s |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | B | 0 of 5 | 2.9 s / 3.2 s | 21 / 28 | 52 / 73 | 70 / 100 | 107 / 163 |
| 10,000 | MySQL 8.0.46 | REPEATABLE READ | serial | 2 | C | 5 of 5 | 11.5 s / 14.8 s | 20 / 22 | 39 / 48 | 52 / 60 | 105 / 118 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 0 | A | 5 of 5 | 61.6 s / 74.0 s | 34 / 35 | 84 / 104 | 130 / 316 | 708 / 769 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 0 | C | 5 of 5 | 66.1 s / 72.7 s | 35 / 36 | 90 / 97 | 137 / 335 | 465 / 1.1 s |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | A | 5 of 5 | 71.6 s / 76.8 s | 34 / 37 | 86 / 96 | 139 / 265 | 766 / 1.3 s |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | B | 0 of 5 | 5.7 s / 6.4 s | 36 / 45 | 80 / 90 | 128 / 139 | 156 / 172 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 1 | C | 5 of 5 | 66.1 s / 101.9 s | 34 / 37 | 85 / 187 | 131 / 579 | 669 / 1.2 s |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | A | 5 of 5 | 69.2 s / 108.4 s | 33 / 38 | 82 / 148 | 129 / 584 | 848 / 1.7 s |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | B | 0 of 5 | 5.6 s / 6.0 s | 34 / 38 | 92 / 115 | 131 / 145 | 181 / 307 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | random | 2 | C | 5 of 5 | 62.5 s / 74.1 s | 32 / 37 | 75 / 98 | 127 / 156 | 703 / 984 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | A | 5 of 5 | 7.2 s / 8.2 s | 22 / 28 | 44 / 57 | 62 / 76 | 80 / 119 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 0 | C | 5 of 5 | 7.6 s / 7.9 s | 23 / 28 | 53 / 56 | 68 / 74 | 94 / 111 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | A | 5 of 5 | 9.6 s / 11.2 s | 22 / 32 | 49 / 63 | 66 / 82 | 106 / 121 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | B | 0 of 5 | 2.8 s / 3.4 s | 24 / 36 | 49 / 73 | 58 / 112 | 75 / 126 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 1 | C | 5 of 5 | 8.1 s / 9.0 s | 23 / 29 | 44 / 61 | 60 / 85 | 96 / 130 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | A | 5 of 5 | 10.3 s / 11.4 s | 24 / 28 | 57 / 65 | 85 / 99 | 105 / 142 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | B | 0 of 5 | 3.1 s / 3.4 s | 24 / 35 | 75 / 86 | 94 / 116 | 115 / 136 |
| 10,000 | MySQL 8.4.6 | READ COMMITTED | serial | 2 | C | 5 of 5 | 7.8 s / 8.9 s | 22 / 28 | 50 / 57 | 72 / 80 | 94 / 114 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | A | 5 of 5 | 61.3 s / 67.6 s | 33 / 33 | 80 / 89 | 127 / 156 | 23.4 s / 36.2 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 0 | C | 5 of 5 | 62.0 s / 66.8 s | 34 / 34 | 82 / 88 | 128 / 138 | 18.9 s / 24.1 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | A | 5 of 5 | 66.1 s / 73.1 s | 34 / 37 | 83 / 86 | 130 / 141 | 7.1 s / 44.1 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | B | 0 of 5 | 5.4 s / 7.0 s | 36 / 44 | 82 / 92 | 127 / 142 | 253 / 1.2 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 1 | C | 5 of 5 | 62.1 s / 69.8 s | 35 / 38 | 87 / 95 | 136 / 267 | 18.0 s / 32.8 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | A | 5 of 5 | 73.6 s / 78.8 s | 34 / 39 | 96 / 99 | 138 / 301 | 3.8 s / 29.9 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | B | 0 of 5 | 5.8 s / 6.7 s | 38 / 45 | 94 / 114 | 155 / 167 | 549 / 839 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | random | 2 | C | 5 of 5 | 59.4 s / 67.5 s | 34 / 38 | 83 / 94 | 129 / 145 | 24.7 s / 37.5 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | A | 5 of 5 | 7.2 s / 7.8 s | 21 / 23 | 41 / 53 | 62 / 74 | 94 / 238 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 0 | C | 5 of 5 | 7.6 s / 8.4 s | 23 / 28 | 49 / 60 | 71 / 84 | 122 / 211 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | A | 5 of 5 | 10.1 s / 10.4 s | 25 / 25 | 50 / 60 | 80 / 8.1 s | 7.7 s / 8.1 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | B | 0 of 5 | 2.8 s / 3.1 s | 24 / 36 | 48 / 71 | 68 / 100 | 80 / 157 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 1 | C | 5 of 5 | 7.7 s / 8.6 s | 23 / 31 | 45 / 63 | 59 / 83 | 93 / 332 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | A | 5 of 5 | 10.4 s / 11.9 s | 26 / 37 | 74 / 91 | 136 / 9.1 s | 7.7 s / 9.1 s |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | B | 0 of 5 | 3.3 s / 3.3 s | 25 / 32 | 77 / 82 | 102 / 118 | 129 / 142 |
| 10,000 | MySQL 8.4.6 | REPEATABLE READ | serial | 2 | C | 5 of 5 | 7.7 s / 8.6 s | 22 / 27 | 46 / 58 | 71 / 75 | 112 / 145 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | A | 5 of 5 | 9.4 s / 10.7 s | 12 / 14 | 35 / 37 | 49 / 63 | 119 / 283 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 0 | C | 5 of 5 | 7.0 s / 7.5 s | 11 / 14 | 29 / 38 | 39 / 54 | 72 / 98 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | A | 5 of 5 | 10.4 s / 13.0 s | 13 / 14 | 37 / 41 | 55 / 62 | 101 / 260 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | B | 0 of 5 | 4.3 s / 4.8 s | 13 / 15 | 39 / 45 | 55 / 66 | 87 / 112 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 1 | C | 5 of 5 | 6.8 s / 7.9 s | 13 / 14 | 34 / 39 | 50 / 58 | 242 / 373 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | A | 5 of 5 | 10.5 s / 12.3 s | 11 / 14 | 33 / 39 | 52 / 68 | 209 / 333 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | B | 0 of 5 | 4.3 s / 5.1 s | 11 / 13 | 33 / 40 | 57 / 61 | 108 / 139 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | random | 2 | C | 5 of 5 | 7.8 s / 9.8 s | 11 / 12 | 30 / 36 | 46 / 66 | 105 / 293 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | A | 5 of 5 | 3.2 s / 3.8 s | 10 / 14 | 27 / 35 | 44 / 48 | 69 / 274 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 0 | C | 5 of 5 | 3.1 s / 3.3 s | 10 / 12 | 25 / 32 | 35 / 45 | 60 / 75 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | A | 5 of 5 | 4.8 s / 6.1 s | 11 / 13 | 28 / 36 | 41 / 50 | 70 / 85 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | B | 2 of 5 | 3.4 s / 4.4 s | 10 / 14 | 29 / 41 | 43 / 59 | 81 / 94 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 1 | C | 5 of 5 | 3.0 s / 3.5 s | 11 / 16 | 28 / 39 | 43 / 57 | 79 / 101 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | A | 5 of 5 | 5.4 s / 6.2 s | 11 / 13 | 32 / 37 | 49 / 54 | 87 / 213 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | B | 0 of 5 | 3.3 s / 3.5 s | 10 / 16 | 33 / 45 | 51 / 60 | 94 / 117 |
| 10,000 | PostgreSQL 16.16 | READ COMMITTED | serial | 2 | C | 5 of 5 | 3.3 s / 3.5 s | 11 / 13 | 31 / 34 | 47 / 51 | 69 / 83 |
