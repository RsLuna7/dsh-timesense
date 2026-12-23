import json, random, sys
random.seed(20261223)
xs = [12345, 12.125, 1234.5, 99995, 1.0005, 0.00012345, 0.5, 2.5, 10005, 10015, 0.0001, 1e-5, 123456789, 1e300, 5e-324, 1/3, 2/3]
xs += [random.uniform(0, 100) for _ in range(800)]
xs += [random.uniform(0, 1e6) for _ in range(300)]
xs += [10 ** random.uniform(-8, 8) for _ in range(500)]
xs += [random.randint(10000, 99999) for _ in range(200)]          # 5-digit integers: many exact ties
xs += [random.randint(0, 9999) + random.choice([0.5, 0.25, 0.125, 0.375]) for _ in range(200)]
json.dump([[x, format(x, '.4g')] for x in xs], sys.stdout)
