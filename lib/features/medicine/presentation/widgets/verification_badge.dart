import 'package:flutter/material.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_state.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_presentation.dart';

class VerificationBadge extends StatelessWidget {
  const VerificationBadge({super.key, required this.state});

  final VerificationState state;

  @override
  Widget build(BuildContext context) {
    final style = VerificationStyle.of(state);
    final color = style.color;

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      decoration: BoxDecoration(
        color: color.withAlpha(30),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color, width: 1.5),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(style.icon, color: color, size: 18),
          const SizedBox(width: 6),
          Text(
            style.label,
            style: TextStyle(
              color: color,
              fontWeight: FontWeight.bold,
              fontSize: 14,
            ),
          ),
        ],
      ),
    );
  }
}
