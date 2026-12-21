#include "kernels.h"
#include <stddef.h>

int signum(int32_t value) {
  return (value > 0) - (value < 0);
}

void scale(int n, sample_t *x, int stride, sample_t factor) {
  for (int i = 0; i < n; ++i) x[(size_t)i * stride] *= factor;
}

float sum(int n, const float *x) {
  float total = 0;
  for (int i = 0; i < n; ++i) total += x[i];
  return total;
}
