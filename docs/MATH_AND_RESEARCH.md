# Mathematical Foundation & Research Design

This document explains the mathematical formulation behind Aegis, why each algorithmic choice is made, and what assumptions underlie our experimental comparisons.

---

## 1. Problem Formulation: Contextual Multi-Armed Bandits for Routing

Consider a gateway facing $K$ backend servers $\mathcal{A} = \{1, \dots, K\}$. At request arrival $t = 1, 2, \dots, T$:

1. The gateway observes a per-arm context vector $x_{t,a} \in \mathbb{R}^d$ for each backend $a \in \mathcal{A}$:
   $$x_{t,a} = \begin{bmatrix} 1 \\ \mathbb{I}[\text{type}_t = \text{compute}] \\ \mathbb{I}[\text{type}_t = \text{io}] \\ \text{complexity}_t \\ \min(\text{inFlight}_{t,a} / C_{\text{ref}},\, 2) \end{bmatrix} \in \mathbb{R}^5$$
   - The bias coordinate $1$ captures each backend's baseline speed.
   - Workload indicators $(\text{isCompute}, \text{isIo}, \text{complexity})$ allow the policy to learn workload-specific affinity (e.g., CPU-optimized vs I/O-optimized backends).
   - $\text{inFlight}_{t,a} / C_{\text{ref}}$ exposes current gateway-side concurrency pressure on backend $a$, allowing LinUCB to learn contention sensitivity.

2. The gateway selects a backend $a_t \in \mathcal{A}$ and forwards the request.

3. When the request finishes (or fails/times out), the gateway observes HTTP status $s_t$ and end-to-end forwarding latency $L_t \ge 0$ (ms), and computes a bounded scalar reward $r_t \in [0, 1]$:
   $$r_t = \begin{cases} 0 & \text{if } s_t \ge 500 \text{ or network/timeout error} \\ \dfrac{1}{1 + L_t / \tau} & \text{otherwise} \end{cases}$$
   where $\tau > 0$ is a latency reference scale (`rewardTauMs`, default $1000\text{ ms}$).

### Why this reward function?
- **Boundedness ($r_t \in [0, 1]$)**: LinUCB confidence intervals assume sub-Gaussian/bounded noise; normalizing rewards into $[0, 1]$ keeps the exploration parameter $\alpha$ scale-invariant across different millisecond regimes.
- **Strict monotonicity**: Unlike clipped linear rewards $\max(0, 1 - L_t / L_{\max})$, $\frac{1}{1 + L_t / \tau}$ never saturates to $0$ for large latency spikes, ensuring failures ($r_t = 0$) remain strictly worse than any finite successful response.

---

## 2. Disjoint LinUCB & Ridge Regression Derivation

Under the **linear realizability assumption**, each backend $a$ has an unknown parameter vector $\theta_a^* \in \mathbb{R}^d$ such that:
$$\mathbb{E}[r_t \mid x_{t,a}, a] = (\theta_a^*)^\top x_{t,a}$$

Given past observations $\{(x_{s,a}, r_s)\}_{s \in \mathcal{S}_a}$ routed to arm $a$, Ridge Regression minimizes the $\ell_2$-regularized squared error:
$$\hat{\theta}_a = \arg\min_{\theta \in \mathbb{R}^d} \left( \sum_{s \in \mathcal{S}_a} \left(r_s - \theta^\top x_{s,a}\right)^2 + \lambda \|\theta\|_2^2 \right)$$

Setting the gradient to zero yields the closed-form normal equations:
$$A_a \hat{\theta}_a = b_a$$
where:
$$A_a = \lambda I_d + \sum_{s \in \mathcal{S}_a} x_{s,a} x_{s,a}^\top \in \mathbb{R}^{d \times d}, \qquad b_a = \sum_{s \in \mathcal{S}_a} r_s x_{s,a} \in \mathbb{R}^d$$

### Confidence Ellipsoid & UCB Scoring
Because $A_a^{-1}$ estimates the posterior/estimation covariance of $\hat{\theta}_a$ (up to noise variance $\sigma^2$), the predictive standard deviation along direction $x_{t,a}$ is proportional to $\sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}$. LinUCB (Li et al., 2010) acts optimistically under uncertainty by maximizing the Upper Confidence Bound:
$$p_{t,a} = \underbrace{\hat{\theta}_a^\top x_{t,a}}_{\text{exploitation}} + \underbrace{\alpha \sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}}_{\text{exploration bonus}}$$

### Numerical Implementation: Cholesky vs. Sherman-Morrison
Instead of maintaining $A_a^{-1}$ via incremental rank-1 Sherman-Morrison updates—which can accumulate floating-point drift over long runs and complicates prior preservation under discounting—Aegis stores $A_a$ explicitly ($d = 5$) and factors $A_a = L_a L_a^\top$ via Cholesky decomposition (guaranteed to exist because $\lambda > 0 \implies A_a \succ 0$). Solving both $A_a \hat{\theta}_a = b_a$ and $A_a z_a = x_{t,a}$ via forward/back substitution takes $O(d^3)$ operations ($\approx 50$–$100\,\mu\text{s}$ total across 3 arms in Node.js).

---

## 3. Non-Stationarity: Discounted LinUCB ($\gamma \in (0, 1]$)

Standard LinUCB ($\gamma = 1$) assumes stationary $\theta_a^*$. If a fast backend degrades or crashes mid-run after hundreds of requests, $A_a$ has already grown large, shrinking $x^\top A_a^{-1} x \to 0$ and giving new observations $O(1/t)$ weight.

With **Discounted LinUCB** (Russac et al., 2019), at every completed step all arms decay exponentially toward the prior $(\lambda I_d, 0)$:
$$A_k \leftarrow \gamma A_k + (1 - \gamma)\lambda I_d, \qquad b_k \leftarrow \gamma b_k \qquad (\forall k \in \mathcal{A})$$
followed by adding the new observation $(x_{t,a_t} x_{t,a_t}^\top,\, r_t x_{t,a_t})$ to the chosen arm $a_t$.

Notice two properties of this global prior-preserving decay:
1. When $\gamma = 1$, it reduces identically to standard LinUCB.
2. When $\gamma < 1$ and an arm $a$ stops being selected (e.g., after failing), its covariance $A_a \to \lambda I_d$ and $\hat{\theta}_a \to 0$. Consequently, its exploration bonus $\alpha \sqrt{x^\top A_a^{-1} x}$ grows back toward $\alpha \|x\| / \sqrt{\lambda}$, enabling automatic re-probing and recovery detection—provided $\alpha / \sqrt{\lambda}$ is scaled compatibly with the $[0, 1]$ reward range.

---

## 4. Oracle Comparison & Regret

We evaluate instantaneous and cumulative reward regret against an offline **Oracle** policy:
$$\text{Regret}(T) = \sum_{t=1}^{T} \left( r_t^* - r_t \right), \qquad r_t^* = \max_{a \in \mathcal{A}} \mathbb{E}[r_t \mid x_t, a, \text{phase}_t]$$

### Explicit Oracle Assumptions
1. The Oracle has clairvoyant knowledge of every backend's phase-specific parameters (`baseDelayMs`, `computeMultiplier`, `ioMultiplier`, `failRate`, `down`).
2. Expected latency is evaluated at zero-queue baseline without stochastic jitter/spikes; therefore in `concurrent-saturation` or `noisy-latency`, negative empirical regret fluctuations can occur at individual steps due to randomness or queue effects.
3. Under stationary linear rewards, a well-tuned bandit achieves sublinear regret $O(d\sqrt{T}\ln T)$, whereas Round Robin incurs linear regret $\Omega(T)$ whenever backends are heterogeneous.

---

## 5. Known Limitations & Honest Negative Cases

1. **Homogeneous backends**: When all backends have identical latency, exploration overhead offers no asymptotic latency gain over Round Robin ($O(1)$).
2. **Asynchronous delayed feedback**: Under high concurrency, multiple requests can select the same backend before the first response returns and updates $(A_a, b_a)$.
3. **Gateway-local state**: Outstanding counts and bandit matrices live in a single gateway process; multiple gateway replicas would require shared state (e.g., Redis) or decentralized aggregation.
