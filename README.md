# Aegis

Adaptive HTTP API gateway in TypeScript/Node.js comparing **Round Robin**, **Least Outstanding Requests**, and **Discounted LinUCB** across heterogeneous and failing backends (`./aegis-gateway`).

## Quickstart

```bash
cd aegis-gateway
npm install
npm run typecheck
bash experiments/run.sh
```

---

## Mathematical Foundations

### Part 1: The Decision Problem & Regret

* **Arms (Actions):** $a \in \{A, B, C\}$ represent the $K = 3$ backend servers. At each incoming request $t = 1, 2, \dots, T$, the gateway selects one backend $a_t \in \{A, B, C\}$ using one of three routing policies: **Round Robin**, **Least Outstanding Requests**, or **Discounted LinUCB**.
* **Reward Function:** Let $L_t \ge 0$ be the observed end-to-end latency (in ms) and $s_t$ be the HTTP status code for request $t$. Using a reference latency scale $\tau > 0$ (`rewardTauMs = 200` ms), the realized scalar reward $r_t \in [0, 1]$ is:

$$
r_t = \begin{cases} 0 & \text{if } s_t \ge 500 \text{ or network/timeout error} \\ \dfrac{1}{1 + L_t / \tau} & \text{otherwise} \end{cases}
$$

* **True Mean Rewards:** $\mu_a = \mathbb{E}[r_t \mid a_t = a]$ denotes the true (unknown) expected reward of backend $a$ in a stationary setting.
* **Oracle Mean:** $\mu^*$ is the expected reward of an omniscient Oracle that always selects the optimal backend:

$$
\mu^* = \max_{a \in \{A, B, C\}} \mu_a
$$

* **Suboptimality Gap & Cumulative Regret:** Defining the per-step suboptimality gap of arm $a$ as $\Delta_a = \mu^* - \mu_a \ge 0$, the cumulative regret after $T$ requests is:

$$
\text{Regret}(T) = \sum_{t=1}^{T} (\mu^* - \mu_{a_t}) = \sum_{t=1}^{T} \Delta_{a_t}
$$

* **Regret for Round Robin:** Assuming $T$ is a multiple of $K = 3$ and backend $B$ is optimal ($\mu_B = \mu^* \implies \Delta_B = 0$), Round Robin routes $T/3$ requests to each server regardless of performance:

$$
\text{Regret}_{\text{RR}}(T) = \frac{T}{3}\Delta_A + \frac{T}{3}\Delta_B + \frac{T}{3}\Delta_C = \left(\frac{\Delta_A + \Delta_C}{3}\right)T
$$

Hence, Round Robin incurs linear regret $\Omega(T)$, meaning its average per-request regret $\text{Regret}(T)/T$ never vanishes.

---

### Part 2: Confidence Bounds & UCB1

#### 2.1 Confidence-Interval Action Selection

Suppose arm $a$ has been selected $n_a$ times up to step $t$, yielding observed rewards $r_1, \dots, r_{n_a} \in [0, 1]$ and sample mean:

$$
\hat{\mu}_a = \frac{1}{n_a} \sum_{i=1}^{n_a} r_i
$$

When $n_a = 1$, $\hat{\mu}_a$ is noisy; when $n_a = 500$, the sample mean closely approximates $\mu_a$. Rather than ranking arms solely by $\hat{\mu}_a$, UCB ranks each arm by the upper endpoint of a high-probability confidence interval:

$$
\text{UCB}_a(t) = \underbrace{\hat{\mu}_a}_{\text{exploitation}} + \underbrace{\text{uncertainty bonus}_a}_{\text{exploration}}
$$

#### 2.2 Deriving the Bonus via Hoeffding's Inequality

Because $r_i \in [0, 1]$, Hoeffding's inequality bounds the probability that the true mean exceeds the sample mean by $\epsilon > 0$:

$$
\mathbb{P}(\mu_a - \hat{\mu}_a \ge \epsilon) \le \exp(-2n_a \epsilon^2)
$$

Setting the tail-failure probability to $t^{-4}$ so that confidence tightens as total requests $t$ grow:

$$
\exp(-2n_a \epsilon^2) = t^{-4} \implies -2n_a \epsilon^2 = -4 \ln t \implies \epsilon = \sqrt{\frac{2 \ln t}{n_a}}
$$

This yields the UCB1 score (Auer et al., 2002):

$$
\text{UCB}_a(t) = \hat{\mu}_a + \sqrt{\frac{2 \ln t}{n_a}}
$$

---

### Part 3: Adding Context — Ridge Regression

#### 3.1 The Linear Reward Model

At step $t$, the gateway observes a per-arm context vector $x_{t,a} \in \mathbb{R}^d$. Each arm $a$ has an unknown true parameter vector $\theta_a^* \in \mathbb{R}^d$ such that:

$$
\mathbb{E}[r_t \mid x_{t,a}, a_t = a] = (\theta_a^*)^\top x_{t,a}
$$

In Aegis ($d = 2$), let `inFlight` be the number of active requests currently executing on backend $a$ and $C = 10$ be the concurrency normalization scale. Defining normalized load $z_{t,a}$ gives the context vector:

$$
z_{t,a} = \min\!\left(\frac{\text{inFlight}_{t,a}}{C},\; 2\right), \qquad x_{t,a} = \begin{bmatrix} 1 \\ z_{t,a} \end{bmatrix}
$$

which gives the linear model $\hat{r} = \theta_0 + \theta_1 z = \theta^\top x$.

#### 3.2 Deriving Ridge Regression

Let $n$ be the number of completed requests routed to arm $a$ so far, $X \in \mathbb{R}^{n \times d}$ be the design matrix whose $i$-th row is $x_i^\top$, $r \in \mathbb{R}^n$ be the corresponding vector of observed rewards, and $I_d$ be the $d \times d$ identity matrix. Because $X^\top X$ is singular when $n < d$, Ridge Regression adds an $\ell_2$ penalty $\lambda \lVert \theta \rVert_2^2$ (with regularization parameter $\lambda > 0$):

$$
J_{\text{Ridge}}(\theta) = (r - X\theta)^\top (r - X\theta) + \lambda \theta^\top \theta
$$

In 2D ($x_i = [1, z_i]^\top$), $J(\theta_0, \theta_1) = \sum_{i=1}^{n} (r_i - \theta_0 - \theta_1 z_i)^2 + \lambda(\theta_0^2 + \theta_1^2)$. Setting partial derivatives to zero:

$$
\frac{\partial J}{\partial \theta_0} = 0 \implies (\lambda + n)\theta_0 + \left(\sum_{i=1}^{n} z_i\right)\theta_1 = \sum_{i=1}^{n} r_i
$$

$$
\frac{\partial J}{\partial \theta_1} = 0 \implies \left(\sum_{i=1}^{n} z_i\right)\theta_0 + \left(\lambda + \sum_{i=1}^{n} z_i^2\right)\theta_1 = \sum_{i=1}^{n} r_i z_i
$$

In matrix form, this is $A_a \hat{\theta}_a = b_a$:

$$
\begin{bmatrix} \lambda + n & \sum z_i \\ \sum z_i & \lambda + \sum z_i^2 \end{bmatrix} \begin{bmatrix} \theta_0 \\ \theta_1 \end{bmatrix} = \begin{bmatrix} \sum r_i \\ \sum r_i z_i \end{bmatrix}
$$

In general dimension $d$:

$$
A_a = \lambda I_d + X^\top X = \lambda I_d + \sum_{i=1}^{n} x_i x_i^\top, \qquad b_a = X^\top r = \sum_{i=1}^{n} r_i x_i, \qquad \hat{\theta}_a = A_a^{-1} b_a
$$

---

### Part 4: Deriving the LinUCB Confidence Ellipsoid

#### 4.1 True Parameters vs. Estimator vs. Noise

* $\theta_a^*$ is the fixed, unknown true parameter vector of arm $a$ (non-random).
* $\epsilon_i$ is zero-mean independent noise on request $i$ ($\mathbb{E}[\epsilon_i] = 0$, $\text{Var}(\epsilon_i) = \sigma^2$), so $r_i = x_i^\top \theta_a^* + \epsilon_i$. In vector form, $r = X\theta_a^* + \epsilon$ with $\text{Cov}(\epsilon) = \sigma^2 I_n$, where $I_n$ is the $n \times n$ identity matrix.
* $\hat{\theta}_a = A_a^{-1} b_a$ is a random estimator (conditioned on $X$) because $b_a = X^\top r$ depends on $\epsilon$.

#### 4.2 Step-by-Step Covariance Derivation

Substitute $r = X\theta_a^* + \epsilon$ into $\hat{\theta}_a = A_a^{-1} X^\top r$:

$$
\hat{\theta}_a = A_a^{-1} X^\top (X\theta_a^* + \epsilon) = \underbrace{A_a^{-1}(X^\top X)\theta_a^*}_{\text{fixed constant } c} + \underbrace{A_a^{-1} X^\top \epsilon}_{\text{random noise term}}
$$

Applying $\text{Cov}(c + M\epsilon) = M \text{Cov}(\epsilon) M^\top$ with $M = A_a^{-1} X^\top$ (and $M^\top = X A_a^{-1}$ by symmetry of $A_a^{-1}$):

$$
\text{Cov}(\hat{\theta}_a) = (A_a^{-1} X^\top)(\sigma^2 I_n)(X A_a^{-1}) = \sigma^2 A_a^{-1} (X^\top X) A_a^{-1}
$$

Since $A_a = \lambda I_d + X^\top X$, substituting $X^\top X = A_a - \lambda I_d$ gives:

$$
\text{Cov}(\hat{\theta}_a) = \sigma^2 A_a^{-1}(A_a - \lambda I_d)A_a^{-1} = \sigma^2 A_a^{-1} - \sigma^2 \lambda (A_a^{-1})^2 \preceq \sigma^2 A_a^{-1}
$$

where $M_1 \preceq M_2$ denotes Loewner ordering ($M_2 - M_1$ is positive semi-definite), valid because $\lambda > 0$ and $(A_a^{-1})^2 \succeq 0$.

#### 4.3 Prediction Variance & the LinUCB Score

For a new context $x_{t,a}$, the predicted reward is the scalar $x_{t,a}^\top \hat{\theta}_a$. Using $\text{Var}(x^\top Y) = x^\top \text{Cov}(Y) x$:

$$
\text{Var}(x_{t,a}^\top \hat{\theta}_a) = x_{t,a}^\top \text{Cov}(\hat{\theta}_a) x_{t,a} \le \sigma^2 (x_{t,a}^\top A_a^{-1} x_{t,a}) \implies \text{SD}(x_{t,a}^\top \hat{\theta}_a) \le \sigma \sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}
$$

Absorbing $\sigma$ and the confidence level into the tunable exploration hyperparameter $\alpha > 0$ yields the Disjoint LinUCB scoring rule (Li et al., 2010):

$$
p_{t,a} = \underbrace{\hat{\theta}_a^\top x_{t,a}}_{\text{exploitation}} + \underbrace{\alpha \sqrt{x_{t,a}^\top A_a^{-1} x_{t,a}}}_{\text{exploration bonus}}
$$

---

### Part 5: Non-Stationarity (Discounted LinUCB)

#### 5.1 Exponential Discounting

Standard LinUCB ($\gamma = 1$) weights all past observations equally, causing it to adapt slowly after sudden server degradations or crashes. Discounted LinUCB weights an observation from $t - s$ steps ago by $\gamma^{t-s}$, where $\gamma \in (0, 1]$ is the discount factor (`discountFactor = 0.985` in Aegis):

$$
A_{t,a} = \lambda I_d + \sum_{s \le t : a_s = a} \gamma^{t-s} x_s x_s^\top, \qquad b_{t,a} = \sum_{s \le t : a_s = a} \gamma^{t-s} r_s x_s
$$

The effective sample window is $\sum_{k=0}^{\infty} \gamma^k = \frac{1}{1 - \gamma}$ ($\approx 67$ steps for $\gamma = 0.985$, or $\approx 125$ steps for $\gamma = 0.992$). Recursively, on each completed step, all arms decay toward the ridge prior $(\lambda I_d, 0)$ via $A_k \leftarrow \gamma A_k + (1 - \gamma)\lambda I_d$ and $b_k \leftarrow \gamma b_k$, before adding $(x_t x_t^\top, r_t x_t)$ to the chosen arm $a_t$.
